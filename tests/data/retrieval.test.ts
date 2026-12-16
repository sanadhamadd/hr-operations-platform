import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  hybridSearch,
  keywordSearch,
  vectorSearch,
  type SearchResult,
} from "@/lib/data/access/retrieval";
import { collections } from "@/lib/data/internal/collections";
import type { Db } from "@/lib/data/internal/connection";
import { createFakeEmbedder, vectorFilter } from "@/lib/data/internal/embeddings";
import { createIndexer, type Indexer } from "@/lib/data/internal/indexer/indexer";
import { chunkSearchIndexName } from "@/lib/data/internal/migrations/0015-chunk-search-index";
import { chunkVectorIndexName } from "@/lib/data/internal/migrations/0016-chunk-vector-index";
import type { Capabilities } from "@/lib/data/internal/policy";
import {
  createContentService,
  type ContentService,
  type FaqInput,
} from "@/lib/data/internal/privileged/content-service";
import { actingUser } from "@/lib/data/internal/privileged/people-service";

import {
  addMember,
  addOrg,
  capsFor,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./access/fixtures";
import type { TestDatabase } from "./support";

// The access modules are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

let db: TestDatabase;
let root: Db;
let org: Org;
let service: ContentService;
let indexer: Indexer;
let writer: ReturnType<typeof actingUser>;
const viewers = {} as Record<"employee" | "manager" | "otherDepartment" | "hr", Capabilities>;
let otherDepartmentId: string;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const contentAdmin = await db.as("contentAdmin");
  service = createContentService({ client: contentAdmin.client, database: db.name });
  const indexerDb = await db.as("indexer");
  indexer = createIndexer({ client: indexerDb.client, database: db.name });
  org = await addOrg(root);
  const engineering = await root.collection(collections.departments).findOne({ code: "ENG" });
  otherDepartmentId = String(engineering?._id);
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  writer = actingUser({ userId: hr.authUserId });
  const manager = await addMember(root, org, { role: "manager" });
  const employee = await addMember(root, org, {}, { managerId: manager.person._id });
  const elsewhere = await addMember(root, org, {}, { departmentId: engineering?._id });
  viewers.employee = await capsFor(sessionFor(employee.authUserId));
  viewers.manager = await capsFor(sessionFor(manager.authUserId));
  viewers.otherDepartment = await capsFor(sessionFor(elsewhere.authUserId));
  viewers.hr = await capsFor(sessionFor(hr.authUserId));
});

afterAll(async () => {
  await db?.drop();
});

let sequence = 0;
const requestId = () => `req-retrieval-${++sequence}`;

const faq = (change: Partial<FaqInput> = {}): FaqInput => ({
  question: "How many days of leave do I get?",
  answer: "Twenty-five days a year.",
  audiences: ["all"],
  phrasings: [],
  linkedSections: [],
  ...change,
});

/** Creates an FAQ and builds its chunks, as the indexer does after the outbox record. */
async function indexedFaq(change: Partial<FaqInput> = {}) {
  const created = await service.createFaq(writer, faq(change), { requestId: requestId() });
  await indexer.rebuild("faq", oid(created.faqId));
  return created;
}

const oid = (id: string) => {
  const ObjectIdClass = (org.newId() as object).constructor as new (hex: string) => unknown;
  return new ObjectIdClass(id) as never;
};

/** Waits until the search index has caught up with the chunks of the given sources. */
async function searchable(query: string, sourceIds: string[]) {
  await vi.waitFor(
    async () => {
      const found = await root
        .collection(collections.knowledgeChunks)
        .aggregate([
          { $search: { index: chunkSearchIndexName, text: { query, path: "text" } } },
          { $project: { sourceId: 1 } },
        ])
        .toArray();
      const ids = new Set(found.map((chunk) => String(chunk.sourceId)));
      expect(sourceIds.every((id) => ids.has(id))).toBe(true);
    },
    { timeout: 60_000, interval: 250 },
  );
}

/** Waits until the search index no longer holds any chunk of the source for `query`. */
async function unsearchable(query: string, sourceId: string) {
  await vi.waitFor(
    async () => {
      const found = await root
        .collection(collections.knowledgeChunks)
        .aggregate([
          { $search: { index: chunkSearchIndexName, text: { query, path: "text" } } },
          { $match: { sourceId: oid(sourceId) } },
        ])
        .toArray();
      expect(found).toEqual([]);
    },
    { timeout: 60_000, interval: 250 },
  );
}

const ids = (results: SearchResult[]) => results.map((result) => result.id);

describe("who finds what", () => {
  const scoped: Record<string, string> = {};

  beforeAll(async () => {
    for (const [name, audiences] of Object.entries({
      all: ["all"],
      managers: ["managers"],
      hr: ["hr"],
      own: [String(org.departmentId)],
      other: [otherDepartmentId],
    })) {
      const { faqId } = await indexedFaq({
        question: `Where do I park the ${name} van?`,
        answer: "Behind the depot.",
        audiences,
      });
      scoped[name] = faqId;
    }
    await searchable("van depot", Object.values(scoped));
  });

  it.each([
    ["employee", ["all", "own"]],
    ["manager", ["all", "own", "managers"]],
    ["otherDepartment", ["all", "other"]],
    ["hr", ["all", "own", "managers", "hr", "other"]],
  ] as const)(
    "a search by %s finds exactly the FAQs for its audiences",
    async (viewer, readable) => {
      const found = ids(await keywordSearch(viewers[viewer], "park the van at the depot"));
      const expected = readable.map((name) => scoped[name]!);
      expect([...found].sort()).toEqual([...expected].sort());
      // The leak count: FAQs found that this viewer may not read.
      const leaks = found.filter((id) => !expected.includes(id));
      expect(leaks).toHaveLength(0);
    },
  );
});

describe("what a result shows", () => {
  it("answers a phrasing match with the FAQ's own question and answer, never the phrasing", async () => {
    const { faqId } = await indexedFaq({
      question: "Can I store equipment at the office?",
      answer: "Yes, in the locked cupboard on the second floor.",
      phrasings: ["Where can I leave my bicycle overnight"],
    });
    await searchable("bicycle overnight", [faqId]);

    const results = await keywordSearch(viewers.employee, "bicycle overnight");

    expect(results).toEqual([
      {
        kind: "faq",
        id: faqId,
        question: "Can I store equipment at the office?",
        answer: "Yes, in the locked cupboard on the second floor.",
        status: "active",
        score: expect.any(Number),
      },
    ]);
    expect(JSON.stringify(results)).not.toMatch(/bicycle/i);
  });

  it("shows the FAQ as it is now, even before its chunks are rebuilt", async () => {
    const { faqId, version } = await indexedFaq({
      question: "Who signs my expenses?",
      answer: "The finance office signs every claim.",
    });
    await searchable("finance office", [faqId]);
    await service.editFaq(
      writer,
      faqId,
      version,
      faq({ question: "Who signs my expenses?", answer: "Your manager signs them." }),
      {
        reason: "New approver",
        requestId: requestId(),
      },
    );

    const [result] = await keywordSearch(viewers.employee, "finance office");

    expect(result).toMatchObject({ id: faqId, answer: "Your manager signs them." });
  });

  it("drops an FAQ the viewer can no longer read, even before its chunks are rebuilt", async () => {
    const { faqId, version } = await indexedFaq({
      question: "When is the quarterly offsite?",
      answer: "In the spring.",
    });
    await searchable("quarterly offsite", [faqId]);
    await service.editFaq(
      writer,
      faqId,
      version,
      faq({
        question: "When is the quarterly offsite?",
        answer: "In the spring.",
        audiences: ["hr"],
      }),
      { reason: "HR only", requestId: requestId() },
    );

    expect(ids(await keywordSearch(viewers.employee, "quarterly offsite"))).toEqual([]);
    expect(ids(await keywordSearch(viewers.hr, "quarterly offsite"))).toEqual([faqId]);
  });

  it("never returns a merged FAQ", async () => {
    const kept = await indexedFaq({ question: "How do I order a laptop?", answer: "Ask IT." });
    const merged = await indexedFaq({
      question: "Where do I request a notebook computer?",
      answer: "Through the hardware portal.",
    });
    await searchable("notebook computer", [merged.faqId]);
    await service.mergeFaq(writer, merged.faqId, merged.version, kept.faqId, kept.version, {
      reason: "Same question",
      requestId: requestId(),
    });

    // Before the indexer runs, the merged FAQ is dropped by the second read.
    expect(ids(await keywordSearch(viewers.employee, "notebook computer"))).not.toContain(
      merged.faqId,
    );
    await indexer.rebuild("faq", oid(merged.faqId));
    await indexer.rebuild("faq", oid(kept.faqId));
    await unsearchable("hardware portal", merged.faqId);
    expect(ids(await keywordSearch(viewers.employee, "notebook computer"))).not.toContain(
      merged.faqId,
    );
  });

  it("returns at most five results, best first", async () => {
    const created: string[] = [];
    for (let n = 0; n < 7; n++) {
      const { faqId } = await indexedFaq({
        question: `Is the canteen open on day ${n}?`,
        answer: `The canteen ${"opens early ".repeat(n + 1)}on day ${n}.`,
      });
      created.push(faqId);
    }
    await searchable("canteen", created);

    const results = await keywordSearch(viewers.employee, "canteen");

    expect(results).toHaveLength(5);
    const scores = results.map((result) => result.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  it("still returns five when a source the viewer can no longer read ranks above them", async () => {
    const created: string[] = [];
    for (let n = 0; n < 6; n++) {
      const { faqId, version } = await indexedFaq({
        question: `Is the rooftop terrace open in week ${n}?`,
        answer: `The rooftop terrace ${"opens late ".repeat(6 - n)}in week ${n}.`,
      });
      created.push(faqId);
      // The best match becomes HR-only; its chunks still say "all" until they are rebuilt.
      if (n === 0) {
        await service.editFaq(
          writer,
          faqId,
          version,
          faq({
            question: `Is the rooftop terrace open in week ${n}?`,
            answer: `The rooftop terrace ${"opens late ".repeat(6)}in week ${n}.`,
            audiences: ["hr"],
          }),
          { reason: "HR only", requestId: requestId() },
        );
      }
    }
    await searchable("rooftop terrace", created);

    const results = ids(await keywordSearch(viewers.employee, "rooftop terrace opens late"));

    expect(results).toHaveLength(5);
    expect([...results].sort()).toEqual([...created.slice(1)].sort());
  });

  it("marks an FAQ whose answer may be out of date", async () => {
    const { faqId } = await indexedFaq({
      question: "Is the bike shed covered?",
      answer: "Yes, fully covered.",
    });
    await root
      .collection(collections.faqs)
      .updateOne({ _id: oid(faqId) }, { $set: { status: "needs_review" } });
    await searchable("bike shed", [faqId]);

    expect(await keywordSearch(viewers.employee, "bike shed covered")).toContainEqual(
      expect.objectContaining({ id: faqId, status: "needs_review" }),
    );
  });

  it("searches nothing for a question too short or too long", async () => {
    expect(await keywordSearch(viewers.employee, "  a ")).toEqual([]);
    expect(await keywordSearch(viewers.employee, "canteen ".repeat(50))).toEqual([]);
  });
});

describe("policy sections", () => {
  it("are found from the published version only, never from a draft", async () => {
    const { policyId, version } = await service.createPolicy(writer, {
      slug: "travel",
      title: "Travel",
    });
    const first = await service.saveDraft(writer, policyId, version, {
      title: "Travel",
      sections: [{ heading: "Trains", body: "Book standard class tickets." }],
    });
    const published = await service.publish(writer, policyId, first.version, "First version");
    await service.saveDraft(writer, policyId, published.version, {
      title: "Travel",
      sections: [
        { sectionId: first.sectionIds[0], heading: "Trains", body: "Book standard class tickets." },
        { heading: "Airships", body: "Zeppelin journeys need a director's approval." },
      ],
    });
    await indexer.rebuild("policy", oid(policyId));
    await searchable("standard class tickets", [policyId]);

    expect(await keywordSearch(viewers.employee, "standard class tickets")).toEqual([
      {
        kind: "policy_section",
        id: policyId,
        slug: "travel",
        title: "Travel",
        sectionId: first.sectionIds[0],
        heading: "Trains",
        body: "Book standard class tickets.",
        score: expect.any(Number),
      },
    ]);
    expect(await keywordSearch(viewers.hr, "zeppelin journeys")).toEqual([]);
  });

  it("follow a new publish: new text found, removed text gone", async () => {
    const { policyId, version } = await service.createPolicy(writer, {
      slug: "parking",
      title: "Parking",
    });
    const first = await service.saveDraft(writer, policyId, version, {
      title: "Parking",
      sections: [{ heading: "Permits", body: "Collect a permit from reception." }],
    });
    const published = await service.publish(writer, policyId, first.version, "First version");
    await indexer.rebuild("policy", oid(policyId));
    await searchable("permit reception", [policyId]);
    const second = await service.saveDraft(writer, policyId, published.version, {
      title: "Parking",
      sections: [{ heading: "Charging", body: "Electric cars charge in bay four." }],
    });
    await service.publish(writer, policyId, second.version, "Second version");

    // Before the rebuild the old chunk still matches, but the section is gone from the
    // published version, so nothing is shown.
    expect(await keywordSearch(viewers.employee, "permit reception")).toEqual([]);

    await indexer.rebuild("policy", oid(policyId));
    await searchable("electric bay", [policyId]);
    await unsearchable("permit reception", policyId);
    expect(ids(await keywordSearch(viewers.employee, "electric cars bay"))).toEqual([policyId]);
  });
});

describe("vector search", () => {
  const fake = createFakeEmbedder({ model: "fake-retrieval" });
  const scoped: Record<string, string> = {};
  let vectorIndexer: Indexer;

  /** Builds and embeds the FAQ's chunks with the fake model only. */
  async function embeddedFaq(change: Partial<FaqInput>) {
    const created = await indexedFaq(change);
    await vectorIndexer.embed({ sourceId: oid(created.faqId) });
    return created;
  }

  /** Waits until the vector index holds an embedded chunk of each source, for `model`. */
  async function vectorSearchable(sourceIds: string[], model = fake.model) {
    const wanted = sourceIds.map(String);
    await vi.waitFor(
      async () => {
        const found = await root
          .collection(collections.knowledgeChunks)
          .aggregate([
            {
              $vectorSearch: {
                index: chunkVectorIndexName,
                path: "embedding",
                queryVector: await fake.embedQuery("zeppelin"),
                numCandidates: 1_000,
                limit: 1_000,
                filter: { embeddingModel: { $eq: model } },
              },
            },
            { $project: { sourceId: 1 } },
          ])
          .toArray();
        const ids = new Set(found.map((chunk) => String(chunk.sourceId)));
        expect(wanted.every((id) => ids.has(id))).toBe(true);
      },
      { timeout: 60_000, interval: 250 },
    );
  }

  beforeAll(async () => {
    const indexerDb = await db.as("indexer");
    vectorIndexer = createIndexer({ client: indexerDb.client, database: db.name, embedder: fake });
    for (const [name, audiences] of Object.entries({
      all: ["all"],
      managers: ["managers"],
      hr: ["hr"],
      own: [String(org.departmentId)],
      other: [otherDepartmentId],
    })) {
      const { faqId } = await embeddedFaq({
        question: `Where is the ${name} zeppelin hangar?`,
        answer: "Zeppelin hangar beside the airfield.",
        audiences,
      });
      scoped[name] = faqId;
    }
    await vectorSearchable(Object.values(scoped));
  });

  it.each([
    ["employee", ["all", "own"]],
    ["manager", ["all", "own", "managers"]],
    ["otherDepartment", ["all", "other"]],
    ["hr", ["all", "own", "managers", "hr", "other"]],
  ] as const)(
    "by %s finds exactly the FAQs for its audiences, the nearest included",
    async (viewer, readable) => {
      // Word for word the hr FAQ's question: the nearest vector of all, for every viewer.
      const found = ids(
        await vectorSearch(viewers[viewer], "Where is the hr zeppelin hangar?", fake),
      );
      const expected = readable.map((name) => scoped[name]!);
      expect([...found].sort()).toEqual([...expected].sort());
      expect(found.filter((id) => !expected.includes(id))).toHaveLength(0);
    },
  );

  it("scores by similarity, best first, at most five", async () => {
    const results = await vectorSearch(viewers.hr, "Where is the hr zeppelin hangar?", fake);
    expect(results[0]).toMatchObject({ kind: "faq", id: scoped.hr });
    expect(results.length).toBeLessThanOrEqual(5);
    const scores = results.map((result) => result.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(scores.every((score) => score > 0 && score <= 1)).toBe(true);
  });

  it("compares only vectors of its own model", async () => {
    const other = createFakeEmbedder({ model: "fake-other" });
    const otherIndexer = createIndexer({
      client: (await db.as("indexer")).client,
      database: db.name,
      embedder: other,
    });
    const { faqId } = await indexedFaq({
      question: "Where is the blimp zeppelin mooring?",
      answer: "Blimp zeppelin mooring.",
    });
    await otherIndexer.embed({ sourceId: oid(faqId) });
    await vectorSearchable([faqId], other.model);
    expect(ids(await vectorSearch(viewers.hr, "blimp zeppelin mooring", fake))).not.toContain(
      faqId,
    );
    expect(ids(await vectorSearch(viewers.hr, "blimp zeppelin mooring", other))).toContain(faqId);
  });

  it("never scores a chunk of a kind search does not return", async () => {
    const { faqId } = await embeddedFaq({
      question: "Where is the airship zeppelin dock?",
      answer: "Airship dock.",
    });
    // A chunk of another kind for the same source, nearer to the question than any other.
    const text = "airship zeppelin dock question";
    await root.collection(collections.knowledgeChunks).insertOne(
      {
        kind: "open_question",
        sourceId: oid(faqId),
        key: "open",
        audiences: ["all"],
        sourceVersion: 1,
        text,
        needsReview: false,
        embedding: await fake.embedQuery(text),
        embeddingModel: fake.model,
        updatedAt: new Date(),
      },
      { bypassDocumentValidation: true },
    );
    await vectorSearchable([faqId]);
    const hits = await root
      .collection(collections.knowledgeChunks)
      .aggregate([
        {
          $vectorSearch: {
            index: chunkVectorIndexName,
            path: "embedding",
            queryVector: await fake.embedQuery(text),
            numCandidates: 150,
            limit: 25,
            filter: vectorFilter(fake.model, null),
          },
        },
        { $project: { kind: 1 } },
      ])
      .toArray();
    expect(hits.map((hit) => hit.kind)).not.toContain("open_question");
    expect(hits.length).toBeGreaterThan(0);
    await root
      .collection(collections.knowledgeChunks)
      .deleteOne({ kind: "open_question", sourceId: oid(faqId) });
  });

  it("answers a phrasing match with the FAQ's own question and answer, once", async () => {
    const { faqId } = await embeddedFaq({
      question: "Where is the dirigible zeppelin field?",
      answer: "Dirigible field.",
      phrasings: ["dirigible zeppelin field location", "dirigible zeppelin field address"],
    });
    await vectorSearchable([faqId]);
    const results = await vectorSearch(viewers.employee, "dirigible zeppelin field location", fake);
    expect(results.filter((result) => result.id === faqId)).toEqual([
      {
        kind: "faq",
        id: faqId,
        question: "Where is the dirigible zeppelin field?",
        answer: "Dirigible field.",
        status: "active",
        score: expect.any(Number),
      },
    ]);
  });

  it("asks the model nothing for a question too short or too long", async () => {
    const embedQuery = vi.fn(fake.embedQuery);
    const counted = { ...fake, embedQuery };
    expect(await vectorSearch(viewers.hr, "ab", counted)).toEqual([]);
    expect(await vectorSearch(viewers.hr, "x".repeat(301), counted)).toEqual([]);
    expect(embedQuery).not.toHaveBeenCalled();
  });

  it("refuses a question vector of the wrong shape", async () => {
    const wrong = { ...fake, embedQuery: async () => [1, 0] };
    await expect(vectorSearch(viewers.hr, "zeppelin hangar", wrong)).rejects.toThrow(/wrong shape/);
  });

  describe("fused with keyword search", () => {
    beforeAll(async () => {
      await searchable("zeppelin hangar", Object.values(scoped));
    });

    it.each([
      ["employee", ["all", "own"]],
      ["manager", ["all", "own", "managers"]],
      ["otherDepartment", ["all", "other"]],
      ["hr", ["all", "own", "managers", "hr", "other"]],
    ] as const)("by %s finds exactly the FAQs for its audiences", async (viewer, readable) => {
      // Other tests' FAQs may match its common words too; of the scoped ones, exactly these.
      const found = ids(
        await hybridSearch(viewers[viewer], "Where is the hr zeppelin hangar?", fake),
      ).filter((id) => Object.values(scoped).includes(id));
      const expected = readable.map((name) => scoped[name]!);
      expect([...found].sort()).toEqual([...expected].sort());
    });

    it("ranks a source both lists find above one only keyword search finds", async () => {
      // Keyword search ranks the unembedded FAQ first; vector search cannot see it at all.
      const both = await embeddedFaq({
        question: "Where is the gondola for the cable car?",
        answer: "Gondola station.",
      });
      const keywordOnly = await indexedFaq({
        question: "Gondola gondola cable car gondola?",
        answer: "Gondola cable car gondola.",
      });
      await searchable("gondola cable car", [both.faqId, keywordOnly.faqId]);
      await vectorSearchable([both.faqId]);
      const keyword = ids(await keywordSearch(viewers.hr, "gondola cable car"));
      expect(keyword.indexOf(keywordOnly.faqId)).toBeLessThan(keyword.indexOf(both.faqId));

      const found = await hybridSearch(viewers.hr, "gondola cable car", fake);
      expect(ids(found).slice(0, 2)).toEqual([both.faqId, keywordOnly.faqId]);
      const scores = found.map((result) => result.score);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
      expect(scores.every((score) => score > 0 && score <= 1)).toBe(true);
    });

    it("answers a phrasing match once, with the FAQ's own question and answer", async () => {
      const { faqId } = await embeddedFaq({
        question: "Where is the funicular railway?",
        answer: "Funicular station.",
        phrasings: ["funicular railway location", "funicular railway address"],
      });
      await searchable("funicular railway", [faqId]);
      await vectorSearchable([faqId]);
      const results = await hybridSearch(viewers.employee, "funicular railway location", fake);
      expect(results.filter((result) => result.id === faqId)).toEqual([
        {
          kind: "faq",
          id: faqId,
          question: "Where is the funicular railway?",
          answer: "Funicular station.",
          status: "active",
          score: expect.any(Number),
        },
      ]);
    });

    it("searches nothing for a question too short or too long, and refuses a bad vector", async () => {
      const embedQuery = vi.fn(fake.embedQuery);
      const counted = { ...fake, embedQuery };
      expect(await hybridSearch(viewers.hr, "ab", counted)).toEqual([]);
      expect(await hybridSearch(viewers.hr, "x".repeat(301), counted)).toEqual([]);
      expect(embedQuery).not.toHaveBeenCalled();
      const wrong = { ...fake, embedQuery: async () => [1, 0] };
      await expect(hybridSearch(viewers.hr, "zeppelin hangar", wrong)).rejects.toThrow(
        /wrong shape/,
      );
    });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
