import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import { createFakeEmbedder, type Embedder } from "@/lib/data/internal/embeddings";
import type { Db, Document } from "@/lib/data/internal/connection";
import { streamStateId } from "@/lib/data/internal/migrations/0014-knowledge-chunks";
import {
  createContentService,
  type ContentService,
  type FaqInput,
} from "@/lib/data/internal/privileged/content-service";
import {
  createIndexer,
  indexerEnvironment,
  indexerUser,
  phrasingKey,
  sourceOf,
  type Indexer,
} from "@/lib/data/internal/indexer/indexer";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import { userNames } from "@/lib/data/internal/setup";

import { addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import type { TestDatabase } from "./support";

// The services are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * The indexer. Chunks come only from each policy's published version and from FAQs that are not
 * merged, always rebuilt from the current record, so a rebuild repeated, replayed or racing
 * another ends in the same chunks. The outbox follower stores its place and resumes from it.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
let service: ContentService;
let indexer: Indexer;
let indexerDb: Db;
let writer: ReturnType<typeof actingUser>;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const contentAdmin = await db.as("contentAdmin");
  service = createContentService({ client: contentAdmin.client, database: db.name });
  indexerDb = await db.as("indexer");
  indexer = createIndexer({ client: indexerDb.client, database: db.name });
  org = await addOrg(root);
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  writer = actingUser({ userId: hr.authUserId });
});

afterAll(async () => {
  await db?.drop();
});

let sequence = 0;
const requestId = () => `req-indexer-${++sequence}`;
const oid = (id: string) => {
  const ObjectIdClass = (org.newId() as object).constructor as new (hex: string) => unknown;
  return new ObjectIdClass(id) as never;
};

const chunksOf = (id: string) =>
  root
    .collection(collections.knowledgeChunks)
    .find({ sourceId: oid(id) }, { sort: { kind: 1, key: 1 } })
    .toArray();
const stateOf = (kind: "policy" | "faq", id: string) =>
  root.collection(collections.indexerState).findOne({ _id: `${kind}:${id}` as never });
const policyVersion = async (id: string) =>
  Number((await root.collection(collections.policies).findOne({ _id: oid(id) }))!.version);

/** A policy with two published sections, and its section ids. */
async function publishedPolicy(slug: string) {
  const { policyId, version } = await service.createPolicy(writer, { slug, title: "Leave" });
  const draft = await service.saveDraft(writer, policyId, version, {
    title: "Leave",
    sections: [
      { heading: "Allowance", body: "Twenty-five days a year." },
      { heading: "Carry over", body: "Up to five days." },
    ],
  });
  const published = await service.publish(writer, policyId, draft.version, "First version");
  return { policyId, version: published.version, sectionIds: draft.sectionIds };
}

const faq = (change: Partial<FaqInput> = {}): FaqInput => ({
  question: "How many days of leave do I get?",
  answer: "Twenty-five days a year.",
  audiences: ["all"],
  phrasings: ["How much holiday do I get?", "What is my leave allowance?"],
  linkedSections: [],
  ...change,
});

describe("the indexer user", () => {
  it("is the one setup creates", () => {
    expect(indexerUser).toBe(userNames.indexer);
  });

  it("is the only user the indexer connects as", async () => {
    const contentAdmin = await db.as("contentAdmin");
    expect(() => createIndexer({ client: contentAdmin.client, database: db.name })).toThrow(
      /indexer user/,
    );
    expect(() => createIndexer({ client: indexerDb.client, database: "other_db" })).toThrow(
      /indexer user/,
    );
  });
});

describe("policy chunks", () => {
  it("are none for a policy that was never published, whatever its draft says", async () => {
    const { policyId, version } = await service.createPolicy(writer, {
      slug: "draft-only",
      title: "Draft only",
    });
    await service.saveDraft(writer, policyId, version, {
      title: "Draft only",
      sections: [{ heading: "Secret", body: "Not yet published." }],
    });

    await expect(indexer.rebuild("policy", oid(policyId))).resolves.toBe("rebuilt");
    expect(await chunksOf(policyId)).toEqual([]);
    expect((await stateOf("policy", policyId))?.sourceVersion).toBe(await policyVersion(policyId));
  });

  it("are the published sections, for everyone, with heading and body", async () => {
    const { policyId, version, sectionIds } = await publishedPolicy("published-sections");

    await indexer.rebuild("policy", oid(policyId));

    const chunks = await chunksOf(policyId);
    expect(chunks.map((chunk) => chunk.key).sort()).toEqual([...sectionIds].sort());
    const allowance = chunks.find((chunk) => chunk.key === sectionIds[0])!;
    expect(allowance).toMatchObject({
      kind: "policy_section",
      heading: "Allowance",
      text: "Allowance\n\nTwenty-five days a year.",
      audiences: ["all"],
      sourceVersion: version,
      needsReview: false,
    });
    expect(allowance.embedding).toBeUndefined();
  });

  it("keep the published text while a new draft is saved, and never read the draft", async () => {
    const { policyId, version, sectionIds } = await publishedPolicy("draft-not-read");
    await indexer.rebuild("policy", oid(policyId));
    const draft = await service.saveDraft(writer, policyId, version, {
      title: "Leave",
      sections: [{ sectionId: sectionIds[0], heading: "Allowance", body: "Thirty days a year." }],
    });

    await indexer.rebuild("policy", oid(policyId));

    const chunks = await chunksOf(policyId);
    expect(chunks).toHaveLength(2);
    expect(chunks.every((chunk) => chunk.sourceVersion === draft.version)).toBe(true);
    expect(chunks.map((chunk) => chunk.text).join(" ")).not.toContain("Thirty");
  });

  it("follow a new publish: changed text, removed sections gone", async () => {
    const { policyId, version, sectionIds } = await publishedPolicy("republished");
    await indexer.rebuild("policy", oid(policyId));
    const draft = await service.saveDraft(writer, policyId, version, {
      title: "Leave",
      sections: [{ sectionId: sectionIds[0], heading: "Allowance", body: "Thirty days a year." }],
    });
    await service.publish(writer, policyId, draft.version, "Longer leave");

    await indexer.rebuild("policy", oid(policyId));

    const chunks = await chunksOf(policyId);
    expect(chunks.map((chunk) => [chunk.key, chunk.text])).toEqual([
      [sectionIds[0], "Allowance\n\nThirty days a year."],
    ]);
  });

  it("keep an embedding while their text is unchanged, and drop it when the text changes", async () => {
    const { policyId, version, sectionIds } = await publishedPolicy("embeddings");
    await indexer.rebuild("policy", oid(policyId));
    await root
      .collection(collections.knowledgeChunks)
      .updateMany(
        { sourceId: oid(policyId) },
        { $set: { embedding: [0.25, 0.5], embeddingModel: "test-model" } },
      );

    const draft = await service.saveDraft(writer, policyId, version, {
      title: "Leave",
      sections: [
        { sectionId: sectionIds[0], heading: "Allowance", body: "Thirty days a year." },
        { sectionId: sectionIds[1], heading: "Carry over", body: "Up to five days." },
      ],
    });
    await indexer.rebuild("policy", oid(policyId));
    expect((await chunksOf(policyId)).every((chunk) => chunk.embedding?.length === 2)).toBe(true);

    await service.publish(writer, policyId, draft.version, "Longer leave");
    await indexer.rebuild("policy", oid(policyId));
    const chunks = await chunksOf(policyId);
    const changed = chunks.find((chunk) => chunk.key === sectionIds[0])!;
    const unchanged = chunks.find((chunk) => chunk.key === sectionIds[1])!;
    expect(changed.embedding).toBeUndefined();
    expect(changed.embeddingModel).toBeUndefined();
    expect(unchanged).toMatchObject({ embedding: [0.25, 0.5], embeddingModel: "test-model" });
  });
});

describe("FAQ chunks", () => {
  it("are the answer and each phrasing, with the FAQ's audiences", async () => {
    const { faqId, version } = await service.createFaq(
      writer,
      faq({ audiences: ["managers", "hr"] }),
      { requestId: requestId() },
    );

    await indexer.rebuild("faq", oid(faqId));

    const chunks = await chunksOf(faqId);
    expect(chunks.map((chunk) => [chunk.kind, chunk.key, chunk.text])).toEqual(
      [
        ["faq_answer", "answer", "How many days of leave do I get?\n\nTwenty-five days a year."],
        ["faq_phrasing", phrasingKey("How much holiday do I get?"), "How much holiday do I get?"],
        ["faq_phrasing", phrasingKey("What is my leave allowance?"), "What is my leave allowance?"],
      ].sort((a, b) => `${a[0]}${a[1]}`.localeCompare(`${b[0]}${b[1]}`)),
    );
    for (const chunk of chunks) {
      expect(chunk).toMatchObject({
        audiences: ["managers", "hr"],
        sourceVersion: version,
        needsReview: false,
      });
    }
  });

  it("follow an edit: new audiences, a removed phrasing gone", async () => {
    const { faqId, version } = await service.createFaq(writer, faq(), { requestId: requestId() });
    await indexer.rebuild("faq", oid(faqId));
    await service.editFaq(
      writer,
      faqId,
      version,
      faq({ audiences: ["managers"], phrasings: ["How much holiday do I get?"] }),
      { reason: "Managers only", requestId: requestId() },
    );

    await indexer.rebuild("faq", oid(faqId));

    const chunks = await chunksOf(faqId);
    expect(chunks.map((chunk) => chunk.kind).sort()).toEqual(["faq_answer", "faq_phrasing"]);
    expect(chunks.every((chunk) => chunk.audiences.join() === "managers")).toBe(true);
  });

  it("carry the needs-review mark while an FAQ waits for review", async () => {
    const { policyId, version, sectionIds } = await publishedPolicy("faq-review");
    const { faqId } = await service.createFaq(
      writer,
      faq({ linkedSections: [{ policyId, sectionId: sectionIds[0] }] }),
      { requestId: requestId() },
    );
    const current = await policyVersion(policyId);
    const draft = await service.saveDraft(writer, policyId, current, {
      title: "Leave",
      sections: [{ sectionId: sectionIds[0], heading: "Allowance", body: "Thirty days a year." }],
    });
    expect(version).toBeLessThan(draft.version);
    const published = await service.publish(writer, policyId, draft.version, "Longer leave");
    expect(published.flaggedFaqIds).toEqual([faqId]);

    await indexer.rebuild("faq", oid(faqId));

    const chunks = await chunksOf(faqId);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((chunk) => chunk.needsReview === true)).toBe(true);
  });

  it("are removed when the FAQ is merged, and the survivor gains the merged phrasings", async () => {
    const loser = await service.createFaq(
      writer,
      faq({ question: "Can I take a day off?", phrasings: ["Day off request"] }),
      { requestId: requestId() },
    );
    const survivor = await service.createFaq(writer, faq(), { requestId: requestId() });
    await indexer.rebuild("faq", oid(loser.faqId));
    await indexer.rebuild("faq", oid(survivor.faqId));
    expect(await chunksOf(loser.faqId)).not.toEqual([]);

    await service.mergeFaq(writer, loser.faqId, loser.version, survivor.faqId, survivor.version, {
      reason: "Same question",
      requestId: requestId(),
    });
    await indexer.rebuild("faq", oid(loser.faqId));
    await indexer.rebuild("faq", oid(survivor.faqId));

    expect(await chunksOf(loser.faqId)).toEqual([]);
    const texts = (await chunksOf(survivor.faqId)).map((chunk) => chunk.text);
    expect(texts).toEqual(expect.arrayContaining(["Day off request", "Can I take a day off?"]));
  });

  it("key phrasings by their words, whatever their case or spacing", () => {
    expect(phrasingKey("How  much Holiday?")).toBe(phrasingKey(" how much holiday? "));
    expect(phrasingKey("How much holiday?")).toMatch(/^[0-9a-f]{16}$/);
    expect(phrasingKey("How much holiday?")).not.toBe(phrasingKey("How much leave?"));
  });
});

describe("rebuilding", () => {
  it("again changes nothing", async () => {
    const { faqId } = await service.createFaq(writer, faq(), { requestId: requestId() });
    await indexer.rebuild("faq", oid(faqId));
    const before = await chunksOf(faqId);

    await expect(indexer.rebuild("faq", oid(faqId))).resolves.toBe("unchanged");
    expect(await chunksOf(faqId)).toEqual(before);
  });

  it("from a read older than the last one built changes nothing", async () => {
    const { faqId } = await service.createFaq(writer, faq(), { requestId: requestId() });
    await indexer.rebuild("faq", oid(faqId));
    const before = await chunksOf(faqId);
    // As if a later version had already been built by another rebuild.
    await root
      .collection(collections.indexerState)
      .updateOne({ _id: `faq:${faqId}` as never }, { $set: { sourceVersion: 99 } });

    await expect(indexer.rebuild("faq", oid(faqId))).resolves.toBe("older");
    expect(await chunksOf(faqId)).toEqual(before);
  });

  it("many times at once ends in the same chunks", async () => {
    const { faqId, version } = await service.createFaq(writer, faq(), { requestId: requestId() });
    const results = await Promise.all(
      Array.from({ length: 6 }, () => indexer.rebuild("faq", oid(faqId))),
    );

    expect(results.filter((result) => result === "rebuilt")).toHaveLength(1);
    const chunks = await chunksOf(faqId);
    expect(chunks).toHaveLength(3);
    expect(chunks.every((chunk) => chunk.sourceVersion === version)).toBe(true);
  });

  it("of a source that does not exist leaves no chunks and no record", async () => {
    const missing = String(org.newId());
    await root.collection(collections.knowledgeChunks).insertOne({
      kind: "faq_answer",
      sourceId: oid(missing),
      key: "answer",
      audiences: ["all"],
      sourceVersion: 1,
      text: "Left behind",
      needsReview: false,
      updatedAt: new Date(),
    });

    // A source that cannot be read is never recorded as built.
    await expect(indexer.rebuild("faq", oid(missing))).resolves.toBe("missing");

    expect(await chunksOf(missing)).toEqual([]);
    expect(await stateOf("faq", missing)).toBeNull();
  });
});

describe("reconcile", () => {
  it("rebuilds every source and removes chunks whose source is gone", async () => {
    const { policyId } = await publishedPolicy("reconciled");
    const { faqId } = await service.createFaq(writer, faq(), { requestId: requestId() });
    const orphan = String(org.newId());
    await root.collection(collections.knowledgeChunks).insertOne({
      kind: "policy_section",
      sourceId: oid(orphan),
      key: phrasingKey("orphan"),
      audiences: ["all"],
      sourceVersion: 1,
      text: "Orphan",
      needsReview: false,
      updatedAt: new Date(),
    });

    const result = await indexer.reconcile();

    expect(result.removed).toBe(1);
    expect(result.sources).toBe(
      (await root.collection(collections.policies).countDocuments()) +
        (await root.collection(collections.faqs).countDocuments()),
    );
    expect(await chunksOf(orphan)).toEqual([]);
    expect(await chunksOf(policyId)).toHaveLength(2);
    expect(await chunksOf(faqId)).toHaveLength(3);
  });

  it("keeps the chunks of a source created after it listed the sources", async () => {
    const orphan = String(org.newId());
    await root.collection(collections.knowledgeChunks).insertOne({
      kind: "faq_answer",
      sourceId: oid(orphan),
      key: "answer",
      audiences: ["all"],
      sourceVersion: 1,
      text: "Orphan",
      needsReview: false,
      updatedAt: new Date(),
    });
    await root
      .collection(collections.indexerState)
      .insertOne({ _id: `faq:${orphan}` as never, sourceVersion: 1, updatedAt: new Date() });
    let created = "";

    const result = await indexer.reconcile({
      // As the running indexer would: a new FAQ, built before the sweep starts.
      beforeSweep: async () => {
        ({ faqId: created } = await service.createFaq(writer, faq(), { requestId: requestId() }));
        await indexer.rebuild("faq", oid(created));
      },
    });

    expect(result.removed).toBe(1);
    expect(await chunksOf(created)).toHaveLength(3);
    expect(await stateOf("faq", created)).not.toBeNull();
    await expect(indexer.rebuild("faq", oid(created))).resolves.toBe("unchanged");
    // The source that is really gone loses its built version too, so nothing says it is current.
    expect(await chunksOf(orphan)).toEqual([]);
    expect(await stateOf("faq", orphan)).toBeNull();
  });

  it("rebuilds a source recorded as built whose chunks are gone, or only some of them", async () => {
    const whole = await service.createFaq(writer, faq(), { requestId: requestId() });
    const part = await service.createFaq(writer, faq(), { requestId: requestId() });
    await indexer.rebuild("faq", oid(whole.faqId));
    await indexer.rebuild("faq", oid(part.faqId));
    const chunks = root.collection(collections.knowledgeChunks);
    // As a missed rebuild, a restore or a hand-made deletion would leave them: the built version
    // recorded, the chunks gone.
    await chunks.deleteMany({ sourceId: oid(whole.faqId) });
    await chunks.deleteOne({ sourceId: oid(part.faqId), kind: "faq_phrasing" });

    const result = await indexer.reconcile();

    expect(await chunksOf(whole.faqId)).toHaveLength(3);
    expect(await chunksOf(part.faqId)).toHaveLength(3);
    expect(await stateOf("faq", whole.faqId)).toMatchObject({ sourceVersion: whole.version });
    expect(result).toMatchObject({ failed: 0, unreadable: 0 });
    await expect(indexer.rebuild("faq", oid(whole.faqId))).resolves.toBe("unchanged");
  });

  it("with force rebuilds sources already built, restoring text changed by hand", async () => {
    const { faqId } = await service.createFaq(writer, faq(), { requestId: requestId() });
    await indexer.rebuild("faq", oid(faqId));
    await root
      .collection(collections.knowledgeChunks)
      .updateOne({ sourceId: oid(faqId), kind: "faq_answer" }, { $set: { text: "Changed" } });
    const answer = async () =>
      (await chunksOf(faqId)).find((chunk) => chunk.kind === "faq_answer")?.text;

    await indexer.reconcile();
    expect(await answer()).toBe("Changed");

    await indexer.reconcile({ force: true });
    expect(await answer()).toBe("How many days of leave do I get?\n\nTwenty-five days a year.");
  });
});

describe("following the outbox", () => {
  const waitFor = <T>(check: () => Promise<T>) =>
    vi.waitFor(check, { timeout: 15_000, interval: 100 });

  async function start() {
    const controller = new AbortController();
    let idle = 0;
    const failures: unknown[] = [];
    const reconciled: unknown[] = [];
    const placeBefore = await root
      .collection(collections.indexerState)
      .findOne({ _id: streamStateId as never });
    const running = indexer.follow({
      signal: controller.signal,
      onIdle: () => idle++,
      onFailure: (_source, error) => failures.push(error),
      onReconciled: (result) => reconciled.push(result),
      onReconcileFailure: (error) => failures.push(["reconcile", error]),
    });
    await waitFor(async () => expect(idle).toBeGreaterThan(0));
    // A reconcile or rebuild that failed is reported, not thrown; none should have.
    expect(failures.map(String)).toEqual([]);
    return {
      /** What the follower did before it first caught up, for a failure message. */
      seen: { placeBefore: placeBefore !== null, reconciled },
      async stop() {
        controller.abort();
        await running;
      },
    };
  }

  it("rebuilds what each change names, stores its place, and resumes from it", async () => {
    await root.collection(collections.indexerState).deleteOne({ _id: streamStateId as never });
    // A change made before the follower ever ran is picked up by its first full rebuild.
    const early = await service.createFaq(writer, faq(), { requestId: requestId() });

    const first = await start();
    // On failure, the message says what the follower saw: whether a place was stored, what each
    // reconcile counted, and the FAQ's record and built version.
    expect(
      await chunksOf(early.faqId),
      JSON.stringify({
        ...first.seen,
        built: await stateOf("faq", early.faqId),
        faq: await root
          .collection(collections.faqs)
          .findOne({ _id: oid(early.faqId) }, { projection: { status: 1, version: 1 } }),
      }),
    ).toHaveLength(3);
    const { faqId, version } = await service.createFaq(writer, faq(), { requestId: requestId() });
    await waitFor(async () => expect(await chunksOf(faqId)).toHaveLength(3));
    await waitFor(async () =>
      expect(
        await root.collection(collections.indexerState).findOne({ _id: streamStateId as never }),
      ).toMatchObject({ resumeToken: expect.any(Object) }),
    );
    await first.stop();

    // Made while stopped: the follower resumes after its stored place and still sees it.
    await service.editFaq(writer, faqId, version, faq({ phrasings: [] }), {
      reason: "Fewer phrasings",
      requestId: requestId(),
    });
    expect(await chunksOf(faqId)).toHaveLength(3);

    const second = await start();
    await waitFor(async () => expect(await chunksOf(faqId)).toHaveLength(1));
    await second.stop();
  });
});

describe("following the outbox past a source it cannot build", () => {
  it("reports it, removes its chunks and built version, and goes on to the next change", async () => {
    const failures: string[] = [];
    const follower = await startFollowing((source) => failures.push(String(source.sourceId)));
    // An FAQ no chunk can hold: written as root, past the validators, with its outbox record.
    // Its chunks from an earlier version, for an audience it no longer has, must not stay.
    const broken = String(org.newId());
    await root
      .collection(collections.indexerState)
      .insertOne({ _id: `faq:${broken}` as never, sourceVersion: 1, updatedAt: new Date() });
    await root.collection(collections.knowledgeChunks).insertOne(staleChunk(broken));
    await root.collection(collections.faqs).insertOne(
      {
        _id: oid(broken),
        question: "Broken?",
        answer: "Yes.",
        audiences: [],
        phrasings: [],
        status: "active",
        version: 2,
      },
      { bypassDocumentValidation: true },
    );
    await root
      .collection(collections.contentEvents)
      .insertOne(
        { kind: "faq.edited", sourceId: oid(broken), at: new Date() },
        { bypassDocumentValidation: true },
      );
    const { faqId } = await service.createFaq(writer, faq(), { requestId: requestId() });

    await vi.waitFor(async () => expect(await chunksOf(faqId)).toHaveLength(3), {
      timeout: 15_000,
      interval: 100,
    });
    await follower.stop();

    expect(failures).toEqual([broken]);
    expect(await chunksOf(broken)).toEqual([]);
    expect(await stateOf("faq", broken)).toBeNull();
  });
});

describe("reconcile past a source it cannot build", () => {
  it("removes that source's chunks, reports it, and still builds and sweeps the rest", async () => {
    const broken = await brokenFaq();
    const { faqId } = await service.createFaq(writer, faq(), { requestId: requestId() });
    const orphan = String(org.newId());
    await root.collection(collections.knowledgeChunks).insertOne(staleChunk(orphan));
    const failures: string[] = [];

    const result = await indexer.reconcile({
      onFailure: (source) => failures.push(String(source.sourceId)),
    });

    expect(failures).toContain(broken);
    expect(result.failed).toBe(failures.length);
    expect(await chunksOf(broken)).toEqual([]);
    expect(await stateOf("faq", broken)).toBeNull();
    expect(await chunksOf(faqId)).toHaveLength(3);
    expect(await chunksOf(orphan)).toEqual([]);
  });
});

describe("following the outbox on a schedule", () => {
  it("reconciles as it starts and again at each interval, and reports each run", async () => {
    const { faqId } = await service.createFaq(writer, faq(), { requestId: requestId() });
    await indexer.rebuild("faq", oid(faqId));
    const runs: number[] = [];
    const controller = new AbortController();
    const running = indexer.follow({
      signal: controller.signal,
      reconcileEveryMs: 300,
      onReconciled: (result) => runs.push(result.sources),
      onFailure: () => {},
    });
    try {
      await vi.waitFor(() => expect(runs.length).toBeGreaterThan(0), wait);
      // As a failed rebuild would leave it: no chunks and no built version, and no new event.
      await root.collection(collections.knowledgeChunks).deleteMany({ sourceId: oid(faqId) });
      await root.collection(collections.indexerState).deleteOne({ _id: `faq:${faqId}` as never });
      const orphan = String(org.newId());
      await root.collection(collections.knowledgeChunks).insertOne(staleChunk(orphan));
      const before = runs.length;

      await vi.waitFor(async () => {
        expect(runs.length).toBeGreaterThan(before);
        expect(await chunksOf(faqId)).toHaveLength(3);
        expect(await chunksOf(orphan)).toEqual([]);
      }, wait);
    } finally {
      controller.abort();
      await running;
    }
  });
});

const wait = { timeout: 15_000, interval: 100 };

/** A chunk left from an earlier build, for an audience no reader should match. */
function staleChunk(sourceId: string) {
  return {
    kind: "faq_answer",
    sourceId: oid(sourceId),
    key: "answer",
    audiences: ["managers"],
    sourceVersion: 1,
    text: "An older answer",
    needsReview: false,
    updatedAt: new Date(),
  };
}

/** An FAQ no chunk can hold, written as root past the validators, with chunks from before. */
async function brokenFaq(): Promise<string> {
  const broken = String(org.newId());
  await root.collection(collections.faqs).insertOne(
    {
      _id: oid(broken),
      question: "Broken?",
      answer: "Yes.",
      audiences: [],
      phrasings: [],
      status: "active",
      version: 2,
    },
    { bypassDocumentValidation: true },
  );
  await root.collection(collections.knowledgeChunks).insertOne(staleChunk(broken));
  return broken;
}

/** Starts following, and returns once it has caught up with the outbox. */
async function startFollowing(onFailure: Parameters<Indexer["follow"]>[0]["onFailure"]) {
  const controller = new AbortController();
  let idle = 0;
  const running = indexer.follow({ signal: controller.signal, onIdle: () => idle++, onFailure });
  await vi.waitFor(() => expect(idle).toBeGreaterThan(0), { timeout: 15_000, interval: 100 });
  return {
    async stop() {
      controller.abort();
      await running;
    },
  };
}

describe("embeddings", () => {
  const fake = createFakeEmbedder();
  const withEmbedder = (embedder: Embedder) =>
    createIndexer({ client: indexerDb.client, database: db.name, embedder });
  const textOf = (chunk: Document) => String(chunk.text);

  it("are made for every chunk a reconcile leaves, from each chunk's own text", async () => {
    const { faqId } = await service.createFaq(writer, faq(), { requestId: requestId() });
    const { policyId } = await publishedPolicy("embedded-policy");
    await withEmbedder(fake).reconcile();

    for (const id of [faqId, policyId]) {
      const chunks = await chunksOf(id);
      expect(chunks.length).toBeGreaterThan(0);
      for (const chunk of chunks) {
        expect(chunk.embeddingModel).toBe(fake.model);
        expect(chunk.embedding).toEqual(await fake.embedQuery(textOf(chunk)));
      }
    }
  });

  it("are made again for text that changed, and kept for text that did not", async () => {
    const indexerWithModel = withEmbedder(fake);
    const { faqId, version } = await service.createFaq(writer, faq(), { requestId: requestId() });
    await indexerWithModel.rebuild("faq", oid(faqId));
    await indexerWithModel.embed({ sourceId: oid(faqId) });

    await service.editFaq(writer, faqId, version, faq({ answer: "Thirty days a year." }), {
      reason: "Longer leave",
      requestId: requestId(),
    });
    await indexerWithModel.rebuild("faq", oid(faqId));
    const [answer] = (await chunksOf(faqId)).filter((chunk) => chunk.kind === "faq_answer");
    expect(answer!.embedding).toBeUndefined();
    expect(
      (await chunksOf(faqId)).filter((c) => c.kind === "faq_phrasing").every((c) => c.embedding),
    ).toBe(true);

    expect(await indexerWithModel.embed({ sourceId: oid(faqId) })).toEqual({
      embedded: 1,
      failed: 0,
    });
    const [again] = (await chunksOf(faqId)).filter((chunk) => chunk.kind === "faq_answer");
    expect(textOf(again!)).toContain("Thirty days");
    expect(again!.embedding).toEqual(await fake.embedQuery(textOf(again!)));
  });

  it("of another model are replaced when the model changes", async () => {
    const { faqId } = await service.createFaq(writer, faq(), { requestId: requestId() });
    await withEmbedder(fake).reconcile();
    const next = createFakeEmbedder({ model: "fake-words-v2" });
    await withEmbedder(next).reconcile();
    expect((await chunksOf(faqId)).every((c) => c.embeddingModel === "fake-words-v2")).toBe(true);
  });

  it("are dropped when the text changes while they are made, and made on the next pass", async () => {
    const { faqId } = await service.createFaq(writer, faq({ phrasings: [] }), {
      requestId: requestId(),
    });
    await indexer.rebuild("faq", oid(faqId));
    const racing: Embedder = {
      ...fake,
      async embedPassages(texts) {
        // The chunk's text changes after its vector is asked for and before it is written.
        await root
          .collection(collections.knowledgeChunks)
          .updateOne({ sourceId: oid(faqId) }, { $set: { text: "Changed meanwhile" } });
        return fake.embedPassages(texts);
      },
    };
    expect(await withEmbedder(racing).embed({ sourceId: oid(faqId) })).toEqual({
      embedded: 0,
      failed: 0,
    });
    expect((await chunksOf(faqId))[0]!.embedding).toBeUndefined();

    await withEmbedder(fake).embed({ sourceId: oid(faqId) });
    const [chunk] = await chunksOf(faqId);
    expect(chunk!.embedding).toEqual(await fake.embedQuery("Changed meanwhile"));
  });

  it("never overwrite a vector of the same model written by a later pass", async () => {
    const { faqId } = await service.createFaq(writer, faq({ phrasings: [] }), {
      requestId: requestId(),
    });
    await indexer.rebuild("faq", oid(faqId));
    const later = new Array<number>(fake.dimensions).fill(0).map((_, i) => (i === 1 ? 1 : 0));
    const slow: Embedder = {
      ...fake,
      async embedPassages(texts) {
        await root.collection(collections.knowledgeChunks).updateOne(
          { sourceId: oid(faqId) },
          { $set: { embedding: later, embeddingModel: fake.model } },
          // The test's own vector holds whole numbers, which the schema's doubles refuse.
          { bypassDocumentValidation: true },
        );
        return fake.embedPassages(texts);
      },
    };
    await withEmbedder(slow).embed({ sourceId: oid(faqId) });
    expect((await chunksOf(faqId))[0]!.embedding).toEqual(later);
  });

  it("that cannot be made leave the chunks searchable by keyword and are reported by source", async () => {
    const { faqId } = await service.createFaq(writer, faq(), { requestId: requestId() });
    const failures: string[][] = [];
    const broken: Embedder = {
      ...fake,
      embedPassages: async () => {
        throw new Error("The model is unavailable.");
      },
    };
    const unbuilt: string[] = [];
    await withEmbedder(broken).reconcile({
      onFailure: ({ sourceId }) => unbuilt.push(String(sourceId)),
      onEmbedFailure: (sourceIds) => failures.push(sourceIds.map(String)),
    });
    // Embedding failed, building did not: the FAQ is still built.
    expect(unbuilt).not.toContain(faqId);
    expect(failures.flat()).toContain(faqId);
    const chunks = await chunksOf(faqId);
    expect(chunks).toHaveLength(3);
    expect(chunks.every((chunk) => chunk.embedding === undefined)).toBe(true);

    await withEmbedder(fake).reconcile();
    expect((await chunksOf(faqId)).every((chunk) => chunk.embeddingModel === fake.model)).toBe(
      true,
    );
  });

  it("of the wrong shape are refused and never written", async () => {
    const { faqId } = await service.createFaq(writer, faq({ phrasings: [] }), {
      requestId: requestId(),
    });
    await indexer.rebuild("faq", oid(faqId));
    const short: Embedder = { ...fake, embedPassages: async (texts) => texts.map(() => [1, 0]) };
    expect(await withEmbedder(short).embed({ sourceId: oid(faqId) })).toEqual({
      embedded: 0,
      failed: 1,
    });
    expect((await chunksOf(faqId))[0]!.embedding).toBeUndefined();
  });

  it("are made for each change the follower rebuilds", async () => {
    const controller = new AbortController();
    let idle = 0;
    const running = withEmbedder(fake).follow({
      signal: controller.signal,
      onIdle: () => idle++,
      reconcileEveryMs: 60 * 60 * 1_000,
    });
    try {
      await vi.waitFor(() => expect(idle).toBeGreaterThan(0), { timeout: 60_000, interval: 100 });
      const { faqId } = await service.createFaq(writer, faq(), { requestId: requestId() });
      await vi.waitFor(
        async () => {
          const chunks = await chunksOf(faqId);
          expect(chunks).toHaveLength(3);
          expect(chunks.every((chunk) => chunk.embeddingModel === fake.model)).toBe(true);
        },
        { timeout: 15_000, interval: 100 },
      );
    } finally {
      controller.abort();
      await running;
    }
  });
});

describe("the indexer's settings", () => {
  const directory = () => mkdtempSync(join(tmpdir(), "hr-indexer-env-"));

  it("come from the environment, else .env.local and .env.data, and nothing else is read", () => {
    const dir = directory();
    writeFileSync(join(dir, ".env.local"), "MONGODB_DATABASE=hr_local\nMONGODB_URL=app-url\n");
    writeFileSync(
      join(dir, ".env.data"),
      'MONGODB_ADMIN_PASSWORD=admin\nMONGODB_INDEXER_URL="mongodb://hr-indexer@x"\n',
    );

    expect(indexerEnvironment(dir, {})).toEqual({
      MONGODB_DATABASE: "hr_local",
      MONGODB_INDEXER_URL: "mongodb://hr-indexer@x",
    });
    expect(indexerEnvironment(dir, { MONGODB_DATABASE: "hr_env" }).MONGODB_DATABASE).toBe("hr_env");
    expect(indexerEnvironment(directory(), {})).toEqual({
      MONGODB_DATABASE: undefined,
      MONGODB_INDEXER_URL: undefined,
    });
  });

  it("refuse a setting written twice", () => {
    const dir = directory();
    writeFileSync(join(dir, ".env.data"), "MONGODB_INDEXER_URL=a\nMONGODB_INDEXER_URL=b\n");
    expect(() => indexerEnvironment(dir, {})).toThrow(/more than once in \.env\.data/);
  });
});

describe("outbox records", () => {
  it("name their source by kind", () => {
    const sourceId = org.newId();
    expect(sourceOf({ kind: "policy.published", sourceId })).toEqual({ kind: "policy", sourceId });
    expect(sourceOf({ kind: "faq.flagged", sourceId })).toEqual({ kind: "faq", sourceId });
    expect(sourceOf({ kind: "people.changed", sourceId } as Document)).toBeNull();
    expect(sourceOf({ kind: "faq.edited", sourceId: "not an id" })).toBeNull();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
