import http from "node:http";
import https from "node:https";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { match, type MatchSettings } from "@/lib/data/access/matching";
import { collections } from "@/lib/data/internal/collections";
import type { Db } from "@/lib/data/internal/connection";
import { createFakeEmbedder } from "@/lib/data/internal/embeddings";
import { createIndexer, type Indexer } from "@/lib/data/internal/indexer/indexer";
import { chunkVectorIndexName } from "@/lib/data/internal/migrations/0016-chunk-vector-index";
import type { Capabilities } from "@/lib/data/internal/policy";
import {
  createContentService,
  type ContentService,
  type FaqInput,
} from "@/lib/data/internal/privileged/content-service";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import { guards } from "@/lib/matching/guards";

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

/*
 * FAQ matching against the real container, with the model-free embedder: a phrasing asked word
 * for word scores 1, and a question sharing no word with a chunk scores 0.5.
 */

const fake = createFakeEmbedder({ model: "fake-matching" });
const settings: MatchSettings = {
  bands: { model: fake.model, high: 0.95, possible: 0.8 },
  guards,
};
const openBand: MatchSettings = { ...settings, bands: { ...settings.bands, high: null } };

let db: TestDatabase;
let root: Db;
let org: Org;
let service: ContentService;
let indexer: Indexer;
let writer: ReturnType<typeof actingUser>;
const viewers = {} as Record<"employee" | "manager" | "hr", Capabilities>;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const contentAdmin = await db.as("contentAdmin");
  service = createContentService({ client: contentAdmin.client, database: db.name });
  const indexerDb = await db.as("indexer");
  indexer = createIndexer({ client: indexerDb.client, database: db.name, embedder: fake });
  org = await addOrg(root);
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  writer = actingUser({ userId: hr.authUserId });
  const manager = await addMember(root, org, { role: "manager" });
  const employee = await addMember(root, org, {}, { managerId: manager.person._id });
  viewers.employee = await capsFor(sessionFor(employee.authUserId));
  viewers.manager = await capsFor(sessionFor(manager.authUserId));
  viewers.hr = await capsFor(sessionFor(hr.authUserId));
});

afterAll(async () => {
  await db?.drop();
});

let sequence = 0;
const requestId = () => `req-matching-${++sequence}`;

const oid = (id: string) => {
  const ObjectIdClass = (org.newId() as object).constructor as new (hex: string) => unknown;
  return new ObjectIdClass(id) as never;
};

/** An FAQ asked as `phrasing`, built and embedded, once vector search can find it. */
async function embeddedFaq(phrasing: string, change: Partial<FaqInput> = {}) {
  const created = await service.createFaq(
    writer,
    {
      question: `About ${phrasing.split(" ")[0]}?`,
      answer: "See the handbook.",
      audiences: ["all"],
      phrasings: [phrasing],
      linkedSections: [],
      ...change,
    },
    { requestId: requestId() },
  );
  await indexer.rebuild("faq", oid(created.faqId));
  await indexer.embed({ sourceId: oid(created.faqId) });
  await vectorSearchable(created.faqId);
  return created;
}

/**
 * A published policy with one section, built and embedded. Its chunk is the heading and the body,
 * so asking the heading and body word for word scores 1.
 */
async function embeddedSection(heading: string, body: string) {
  const { policyId } = await service.createPolicy(writer, {
    slug: `matching-policy-${++sequence}`,
    title: "Site rules",
  });
  const { sectionIds, version } = await service.saveDraft(writer, policyId, 1, {
    title: "Site rules",
    sections: [{ heading, body }],
  });
  await service.publish(writer, policyId, version, "First");
  await indexer.rebuild("policy", oid(policyId));
  await indexer.embed({ sourceId: oid(policyId) });
  await vectorSearchable(policyId);
  return { policyId, sectionId: sectionIds[0]! };
}

async function vectorSearchable(faqId: string) {
  await vi.waitFor(
    async () => {
      const found = await root
        .collection(collections.knowledgeChunks)
        .aggregate([
          {
            $vectorSearch: {
              index: chunkVectorIndexName,
              path: "embedding",
              queryVector: await fake.embedQuery("anything"),
              numCandidates: 1_000,
              limit: 1_000,
              filter: { embeddingModel: { $eq: fake.model } },
            },
          },
          { $project: { sourceId: 1 } },
        ])
        .toArray();
      expect(found.map((chunk) => String(chunk.sourceId))).toContain(faqId);
    },
    { timeout: 60_000, interval: 250 },
  );
}

describe("the three states", () => {
  it("answers a clear, confident match", async () => {
    const { faqId } = await embeddedFaq("quokka ferry island crossing times");
    expect(
      await match(viewers.employee, "quokka ferry island crossing times", fake, settings),
    ).toEqual({
      state: "answered",
      band: "high",
      faqId,
      score: 1,
      candidates: [],
      loweredBy: [],
      sections: [],
    });
  });

  it("offers a match below the high band for the asker to confirm", async () => {
    const { faqId } = await embeddedFaq("bandicoot locker key replacement fee");
    const found = await match(viewers.employee, "bandicoot locker key", fake, settings);
    expect(found).toMatchObject({ state: "possible", band: "possible", faqId, loweredBy: [] });
    expect(found.score).toBeLessThan(0.95);
    expect(found.candidates[0]).toEqual({ faqId, score: found.score });
  });

  it("answers nothing when no FAQ reaches the possible band", async () => {
    expect(await match(viewers.employee, "xylophone yodel zither", fake, settings)).toEqual({
      state: "not_answered",
      band: "low",
      faqId: null,
      score: null,
      candidates: [],
      loweredBy: [],
      sections: [],
    });
  });

  it("names the policy sections near a question no FAQ answers, by ids and score only", async () => {
    const section = await embeddedSection("Wallaby", "gate opens at seven for deliveries");
    const found = await match(
      viewers.employee,
      "Wallaby gate opens at seven for deliveries",
      fake,
      settings,
    );
    expect(found).toMatchObject({ state: "not_answered", faqId: null, candidates: [] });
    expect(found.sections[0]).toEqual({ ...section, score: 1 });
    expect(found.sections.length).toBeLessThanOrEqual(3);
    for (const near of found.sections) expect(near.score).toBeGreaterThanOrEqual(0.8);
    expect(
      (await match(viewers.employee, "xylophone yodel zither", fake, settings)).sections,
    ).toEqual([]);
  });

  it("names related sections beside the FAQs a possible match offers", async () => {
    const { faqId } = await embeddedFaq("kookaburra roof access ladder");
    const section = await embeddedSection("Kookaburra", "roof access ladder");
    const found = await match(viewers.employee, "kookaburra roof access ladder", fake, openBand);
    expect(found.state).toBe("possible");
    expect(found.candidates.map((candidate) => candidate.faqId)).toContain(faqId);
    expect(found.sections.map((near) => near.sectionId)).toContain(section.sectionId);
  });

  it("answers nothing for a question too short or too long", async () => {
    expect((await match(viewers.employee, "ab", fake, settings)).state).toBe("not_answered");
    expect((await match(viewers.employee, "x".repeat(301), fake, settings)).state).toBe(
      "not_answered",
    );
  });

  it("answers nothing automatically when the high band is empty", async () => {
    const { faqId } = await embeddedFaq("dingo carpool parking permit renewal");
    const found = await match(
      viewers.employee,
      "dingo carpool parking permit renewal",
      fake,
      openBand,
    );
    expect(found).toMatchObject({ state: "possible", faqId, score: 1, loweredBy: [] });
  });
});

describe("the guards", () => {
  it("lower a top FAQ that barely leads the next", async () => {
    const words =
      "emu desk booking floor plan wing level seat zone hours rules map app pass badge visitor guest room";
    const near = await embeddedFaq(`${words} kiosk`);
    const nearer = await embeddedFaq(`${words} lobby`);
    const found = await match(viewers.employee, `${words} lobby`, fake, settings);
    expect(found).toMatchObject({ state: "possible", faqId: nearer.faqId, loweredBy: ["margin"] });
    expect(found.candidates.map((candidate) => candidate.faqId)).toEqual([
      nearer.faqId,
      near.faqId,
    ]);
  });

  it("lower a question that contrasts two things", async () => {
    const { faqId } = await embeddedFaq("koala leave for fathers, not mothers");
    expect(
      await match(viewers.employee, "koala leave for fathers, not mothers", fake, settings),
    ).toMatchObject({ state: "possible", faqId, loweredBy: ["contrast"] });
  });

  it("lower an FAQ whose answer may be out of date, and still offer it", async () => {
    const { faqId } = await embeddedFaq("wallaby gym membership discount code");
    await root
      .collection(collections.faqs)
      .updateOne({ _id: oid(faqId) }, { $set: { status: "needs_review" } });
    expect(
      await match(viewers.employee, "wallaby gym membership discount code", fake, settings),
    ).toMatchObject({ state: "possible", faqId, score: 1, loweredBy: ["needs_review"] });
  });
});

describe("what a match may offer", () => {
  it.each([
    ["employee", ["all"]],
    ["manager", ["all", "managers"]],
    ["hr", ["all", "managers", "hr"]],
  ] as const)("offers %s only FAQs for its audiences", async (viewer, readable) => {
    // Words no other test uses, so only this viewer's three FAQs are near the question.
    const words = { employee: "platypus lunch", manager: "numbat dinner", hr: "bilby supper" }[
      viewer
    ];
    const scoped: Record<string, string> = {};
    for (const audience of ["all", "managers", "hr"]) {
      const { faqId } = await embeddedFaq(`${words} ${audience}`, {
        audiences: [audience],
      });
      scoped[audience] = faqId;
    }
    const found = await match(viewers[viewer], words, fake, openBand);
    expect(found.state).toBe("possible");
    expect(found.candidates.map((candidate) => candidate.faqId).sort()).toEqual(
      readable.map((audience) => scoped[audience]!).sort(),
    );
  });

  it("never offers a merged FAQ, even before its chunks are rebuilt", async () => {
    const kept = await embeddedFaq("possum printer toner order form");
    const merged = await embeddedFaq("possum printer toner order request");
    await service.mergeFaq(writer, merged.faqId, merged.version, kept.faqId, kept.version, {
      reason: "Same question",
      requestId: requestId(),
    });
    const found = await match(
      viewers.employee,
      "possum printer toner order request",
      fake,
      openBand,
    );
    expect([found.faqId, ...found.candidates.map((candidate) => candidate.faqId)]).not.toContain(
      merged.faqId,
    );
  });

  it("refuses bands set for another model", async () => {
    await expect(
      match(viewers.employee, "anything at all", fake, {
        ...settings,
        bands: { ...settings.bands, model: "another-model" },
      }),
    ).rejects.toThrow(/bands are for another-model/);
  });
});

describe("the network", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("is never used: one question embedding, and nothing else", async () => {
    await embeddedFaq("echidna bicycle shed access card");
    const refuse = () => {
      throw new Error("Matching may not use the network.");
    };
    vi.stubGlobal("fetch", vi.fn(refuse));
    const requests = [
      vi.spyOn(http, "request").mockImplementation(refuse),
      vi.spyOn(http, "get").mockImplementation(refuse),
      vi.spyOn(https, "request").mockImplementation(refuse),
      vi.spyOn(https, "get").mockImplementation(refuse),
    ];
    const embedQuery = vi.fn(fake.embedQuery);
    const embedPassages = vi.fn(fake.embedPassages);

    const found = await match(
      viewers.employee,
      "echidna bicycle shed access card",
      { ...fake, embedQuery, embedPassages },
      settings,
    );

    expect(found.state).toBe("answered");
    expect(embedQuery).toHaveBeenCalledTimes(1);
    expect(embedPassages).not.toHaveBeenCalled();
    for (const request of requests) expect(request).not.toHaveBeenCalled();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
