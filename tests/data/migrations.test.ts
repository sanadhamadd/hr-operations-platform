import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import { staleAnswerPipeline } from "@/lib/data/internal/stale-answers";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  applyMigrations,
  ensureCollection,
  migrations,
  type Migration,
} from "@/lib/data/internal/migrations";

import {
  chunkSearchIndexDefinition,
  chunkSearchIndexMigration,
  chunkSearchIndexName,
  definitionCovers,
} from "@/lib/data/internal/migrations/0015-chunk-search-index";
import {
  chunkVectorIndexDefinition,
  chunkVectorIndexMigration,
  chunkVectorIndexName,
  vectorDefinitionCovers,
} from "@/lib/data/internal/migrations/0016-chunk-vector-index";

import {
  questionVectorIndexDefinition,
  questionVectorIndexName,
} from "@/lib/data/internal/migrations/0018-question-vectors";
import { analyticsIndexesMigration } from "@/lib/data/internal/migrations/0022-analytics-indexes";
import { formsAndRequestsMigration } from "@/lib/data/internal/migrations/0023-forms-and-requests";
import {
  requestQueueIndexMigration,
  requestQueueIndexName,
} from "@/lib/data/internal/migrations/0025-request-queue-index";
import { storedVector } from "@/lib/data/internal/privileged/question-service";

import { idFactory } from "./access/fixtures";
import { createTestDatabase, testDatabaseName, type TestDatabase } from "./support";

// The fixtures reach server-only modules; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

const opened: TestDatabase[] = [];

/** A fresh database, with asserted connections as the migration user and as root. */
async function freshDatabase(tag: string, withMigrations?: readonly Migration[]) {
  const db = await createTestDatabase(import.meta.url, { tag, migrations: withMigrations ?? [] });
  opened.push(db);
  return { ...db, admin: await db.as("admin"), root: await db.as("root") };
}

afterEach(async () => {
  await Promise.all(opened.splice(0).map((db) => db.drop()));
});

/** A migration that only records that it ran, optionally failing or waiting first. */
function tracked(
  id: number,
  calls: number[],
  options: { name?: string; fail?: boolean; delayMs?: number } = {},
): Migration {
  return {
    id,
    name: options.name ?? `migration ${id}`,
    async up() {
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      calls.push(id);
      if (options.fail) throw new Error(`migration ${id} broke`);
    },
  };
}

async function recordedIds(db: Db): Promise<number[]> {
  const records = await db
    .collection(collections.schemaMigrations)
    .find({}, { sort: { _id: 1 } })
    .toArray();
  return records.map((record) => record._id as unknown as number);
}

async function schemaSnapshot(db: Db) {
  const [info] = await db.listCollections({ name: collections.exampleItems }).toArray();
  const indexes = await db.collection(collections.exampleItems).indexes();
  return { options: (info as { options?: Document }).options, indexes };
}

describe("test database names", () => {
  it("stay within MongoDB's 64-character limit and use only safe characters", () => {
    const name = testDatabaseName(
      "/tmp/a very long test file name with spaces and ünïcode.test.ts",
      "and a long tag",
      "0123abcd",
    );
    expect(name.length).toBeLessThanOrEqual(54);
    expect(name).toMatch(/^test_[a-z0-9_]+_0123abcd$/);
  });
});

describe("the project's migrations", () => {
  it("create the example collection with its validator and indexes, and record it", async () => {
    const db = await freshDatabase("first_run", migrations);
    const { options, indexes } = await schemaSnapshot(db.admin);

    expect(options).toMatchObject({
      validationLevel: "strict",
      validationAction: "error",
      validator: { $jsonSchema: { required: ["_id", "title", "status", "createdAt"] } },
    });
    expect(indexes.map((index) => index.name).sort()).toEqual([
      "_id_",
      "status_createdAt",
      "title_unique",
    ]);
    expect(indexes.find((index) => index.name === "title_unique")?.unique).toBe(true);
    expect(await recordedIds(db.admin)).toEqual(migrations.map((migration) => migration.id));
  });

  it("create the people and organisation collections with strict validators and their indexes", async () => {
    const db = await freshDatabase("people", migrations);
    const expectedIndexes: Record<string, string[]> = {
      [collections.departments]: ["_id_", "code_unique"],
      [collections.locations]: ["_id_", "code_unique"],
      [collections.people]: [
        "_id_",
        "authUserId_unique",
        "departmentId_familyName",
        "departmentId_name_sort",
        "employeeNumber_unique",
        "locationId",
        "managerId_employmentStatus",
        "managerId_name_sort",
        "name_sort",
        "workEmail_unique",
      ],
    };

    for (const [name, indexNames] of Object.entries(expectedIndexes)) {
      const [info] = await db.admin.listCollections({ name }).toArray();
      expect((info as { options: Document }).options).toMatchObject({
        validationLevel: "strict",
        validationAction: "error",
        validator: { $jsonSchema: { additionalProperties: false } },
      });
      const indexes = await db.admin.collection(name).indexes();
      expect(indexes.map((index) => index.name).sort()).toEqual(indexNames);
    }

    const people = await db.admin.collection(collections.people).indexes();
    expect(people.find((index) => index.name === "authUserId_unique")).toMatchObject({
      unique: true,
      partialFilterExpression: { authUserId: { $exists: true } },
    });
    expect(people.find((index) => index.name === "workEmail_unique")).toMatchObject({
      unique: true,
      partialFilterExpression: { workEmail: { $exists: true } },
    });
    expect(people.find((index) => index.name === "employeeNumber_unique")?.unique).toBe(true);
    // The directory pages sort, filter and read these under one collation.
    for (const name of ["name_sort", "departmentId_name_sort", "managerId_name_sort"]) {
      expect(people.find((index) => index.name === name)?.collation).toMatchObject({
        locale: "en",
        strength: 2,
      });
    }
    const auditEvents = await db.admin.collection(collections.auditEvents).indexes();
    expect(auditEvents.find((index) => index.name === "target_at_id")?.key).toEqual({
      "target.type": 1,
      "target.id": 1,
      at: -1,
      _id: -1,
    });
    expect(auditEvents.map((index) => index.name)).not.toContain("target_at");
  });

  it("are idempotent: a second run applies nothing and re-running up changes nothing", async () => {
    const db = await freshDatabase("idempotent", migrations);
    const before = await schemaSnapshot(db.admin);

    await expect(applyMigrations(db.admin, migrations)).resolves.toEqual({ applied: [] });
    for (const migration of migrations) await migration.up(db.admin);

    expect(await schemaSnapshot(db.admin)).toEqual(before);
    expect(await recordedIds(db.admin)).toEqual(migrations.map((migration) => migration.id));
  });
});

describe("migration 8", () => {
  const entry = (change: Document = {}) => ({
    _id: "00000000-0000-4000-8000-000000000801",
    trustedFactorIds: [],
    resetAt: new Date("2026-12-03T10:00:00Z"),
    updatedAt: new Date("2026-12-03T10:00:00Z"),
    version: 1,
    ...change,
  });
  const before = migrations.filter((migration) => migration.id < 8);

  it("widens the trust registry's validator to a password expiry, keeping existing entries", async () => {
    const db = await freshDatabase("expiry", before);
    const registry = db.root.collection<{ _id: string } & Document>(collections.factorTrust);
    await registry.insertOne(entry());
    const expiry = { passwordExpiresAt: new Date("2026-12-04T10:00:00Z") };
    await expect(registry.updateOne({ _id: entry()._id }, { $set: expiry })).rejects.toMatchObject({
      code: 121,
    });

    await expect(applyMigrations(db.admin, migrations)).resolves.toEqual({
      applied: [
        8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29,
      ],
    });
    await expect(registry.updateOne({ _id: entry()._id }, { $set: expiry })).resolves.toMatchObject(
      { modifiedCount: 1 },
    );
    await expect(
      registry.updateOne({ _id: entry()._id }, { $set: { passwordExpiresAt: "tomorrow" } }),
    ).rejects.toMatchObject({ code: 121 });
    await expect(
      registry.updateOne({ _id: entry()._id }, { $set: { another: true } }),
    ).rejects.toMatchObject({ code: 121 });
  });

  it("creates the use records with their validator", async () => {
    const db = await freshDatabase("expiry_uses", before);
    expect(
      await db.root.listCollections({ name: collections.passwordExpiryUses }).toArray(),
    ).toEqual([]);
    await expect(applyMigrations(db.admin, migrations)).resolves.toEqual({
      applied: [
        8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29,
      ],
    });
    const uses = db.root.collection<{ _id: string } & Document>(collections.passwordExpiryUses);
    const _id = "00000000-0000-4000-8000-000000000801:1800000000000";
    await expect(uses.insertOne({ _id, usedAt: new Date() })).resolves.toMatchObject({
      acknowledged: true,
    });
    await expect(uses.insertOne({ _id, usedAt: new Date() })).rejects.toMatchObject({
      code: 11000,
    });
    await expect(
      uses.insertOne({ _id: "00000000-0000-4000-8000-000000000801", usedAt: new Date() }),
    ).rejects.toMatchObject({ code: 121 });
  });

  it("is listed before the enrolment grants", () => {
    expect(migrations.map((migration) => migration.id)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26,
      27, 28, 29,
    ]);
  });
});

describe("migration 12", () => {
  let newId: () => unknown = () => {
    throw new Error("No database yet.");
  };
  const writer = "00000000-0000-4000-8000-000000001201";
  const faq = (change: Document = {}) => {
    const at = new Date("2026-12-10T10:00:00Z");
    return {
      question: "How do I book leave?",
      answer: "Ask your manager.",
      audiences: ["all"],
      phrasings: [],
      linkedSections: [],
      status: "active",
      current: { versionId: newId(), number: 1 },
      createdBy: writer,
      createdAt: at,
      updatedAt: at,
      version: 1,
      ...change,
    };
  };
  const review = () => ({
    staleSections: [{ policyId: newId(), sectionId: "0123456789abcdef" }],
    policyVersionId: newId(),
    flaggedAt: new Date(),
  });
  const before = migrations.filter((migration) => migration.id < 12);

  it("keeps existing FAQs, and holds a review only while an FAQ needs review", async () => {
    const db = await freshDatabase("faq_review", before);
    newId = await idFactory(db.root);
    const faqs = db.root.collection(collections.faqs);
    const existing = [faq(), faq({ status: "needs_review" })];
    await faqs.insertMany(existing);
    await expect(
      faqs.insertOne(faq({ status: "needs_review", review: review() })),
    ).rejects.toMatchObject({ code: 121 });

    await expect(applyMigrations(db.admin, migrations)).resolves.toEqual({
      applied: [12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29],
    });
    expect(await faqs.countDocuments()).toBe(2);
    await expect(
      faqs.insertOne(faq({ status: "needs_review", review: review() })),
    ).resolves.toMatchObject({ acknowledged: true });
    for (const refused of [
      faq({ review: review() }),
      faq({ status: "merged", mergedInto: newId(), review: review() }),
      faq({ status: "needs_review", review: { ...review(), staleSections: [] } }),
      faq({ status: "needs_review", review: { ...review(), note: "x" } }),
    ]) {
      await expect(faqs.insertOne(refused)).rejects.toMatchObject({ code: 121 });
    }
    const indexes = (await faqs.indexes()).map((index) => index.name);
    expect(indexes).toContain("linked_sections");
  });

  it("lets the outbox record a flag and a review", async () => {
    const db = await freshDatabase("faq_review_outbox", migrations);
    newId = await idFactory(db.root);
    const outbox = db.root.collection(collections.contentEvents);
    for (const kind of ["faq.flagged", "faq.reviewed", "faq.edited", "policy.published"]) {
      await expect(
        outbox.insertOne({ kind, sourceId: newId(), at: new Date() }),
      ).resolves.toMatchObject({ acknowledged: true });
    }
    await expect(
      outbox.insertOne({ kind: "faq.unknown", sourceId: newId(), at: new Date() }),
    ).rejects.toMatchObject({ code: 121 });
  });
});

describe("migration 13", () => {
  const before = migrations.filter((migration) => migration.id < 13);
  const policy = (id: unknown, change: Document = {}): Document => ({
    _id: id,
    slug: "leave",
    title: "Leave",
    createdBy: "00000000-0000-4000-8000-000000000a01",
    createdAt: new Date(),
    updatedAt: new Date(),
    version: 1,
    ...change,
  });

  it("keeps existing policies, and lets a policy hold a positive link guard", async () => {
    const db = await freshDatabase("policy_link_guard", before);
    const newId = await idFactory(db.root);
    const policies = db.root.collection(collections.policies);
    const existing = newId();
    await policies.insertOne(policy(existing));
    await expect(
      policies.updateOne({ _id: existing as never }, { $inc: { linkGuard: 1 } }),
    ).rejects.toMatchObject({ code: 121 });

    await expect(applyMigrations(db.admin, migrations)).resolves.toEqual({
      applied: [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29],
    });
    expect(await policies.countDocuments()).toBe(1);
    await expect(
      policies.updateOne({ _id: existing as never }, { $inc: { linkGuard: 1 } }),
    ).resolves.toMatchObject({ modifiedCount: 1 });
    for (const linkGuard of [0, "1", 1.5]) {
      await expect(
        policies.insertOne(
          policy(newId(), { slug: `leave-${String(linkGuard).replace(".", "-")}`, linkGuard }),
        ),
      ).rejects.toMatchObject({ code: 121 });
    }
  });
});

describe("migration 14", () => {
  const chunk = (sourceId: unknown, change: Document = {}): Document => ({
    kind: "faq_answer",
    sourceId,
    key: "answer",
    audiences: ["all"],
    sourceVersion: 1,
    text: "How many days?\n\nTwenty-five.",
    needsReview: false,
    updatedAt: new Date(),
    ...change,
  });

  it("adds the chunks, one per piece of a source, with strict validators", async () => {
    const db = await freshDatabase("knowledge_chunks", migrations);
    const newId = await idFactory(db.root);
    const chunks = db.root.collection(collections.knowledgeChunks);
    const [info] = await db.admin.listCollections({ name: collections.knowledgeChunks }).toArray();
    expect((info as { options?: Document }).options).toMatchObject({
      validationLevel: "strict",
      validationAction: "error",
    });
    expect((await chunks.indexes()).map((index) => index.name).sort()).toEqual([
      "_id_",
      "kind_source_key_unique",
      "source",
    ]);

    const sourceId = newId();
    await chunks.insertOne(chunk(sourceId));
    await expect(chunks.insertOne(chunk(sourceId))).rejects.toMatchObject({ code: 11000 });
    await expect(
      chunks.insertOne(
        chunk(sourceId, { key: phrasing, embedding: [0.5, 1.5], embeddingModel: "m" }),
      ),
    ).resolves.toBeTruthy();
    for (const change of [
      { kind: "open_question" },
      { key: "not-a-key" },
      { audiences: [] },
      { sourceVersion: 0 },
      { text: "" },
      { embedding: [0.5] },
      { embeddingModel: "m" },
      { embedding: ["0.5"], embeddingModel: "m" },
      { draft: true },
    ]) {
      await expect(chunks.insertOne(chunk(newId(), change))).rejects.toMatchObject({ code: 121 });
    }
  });

  it("adds the indexer's state: its place in the outbox, and each source's built version", async () => {
    const db = await freshDatabase("indexer_state", migrations);
    const state = db.root.collection(collections.indexerState);
    const at = new Date();
    await state.insertOne({
      _id: "contentEvents" as never,
      resumeToken: { _data: "82" },
      updatedAt: at,
    });
    await state.insertOne({
      _id: "faq:0123456789abcdef01234567" as never,
      sourceVersion: 3,
      updatedAt: at,
    });
    for (const record of [
      { _id: "contentEvents2", resumeToken: {}, updatedAt: at },
      { _id: "policy:0123456789abcdef01234567", updatedAt: at },
      { _id: "policy:0123456789abcdef01234567", resumeToken: {}, updatedAt: at },
      { _id: "people:0123456789abcdef01234567", sourceVersion: 1, updatedAt: at },
    ]) {
      await expect(state.insertOne(record as never)).rejects.toMatchObject({ code: 121 });
    }
  });
});

const phrasing = "0123456789abcdef";

describe("migration 15", () => {
  const searchIndex = async (db: Awaited<ReturnType<typeof freshDatabase>>) =>
    (
      await db.admin
        .collection(collections.knowledgeChunks)
        .listSearchIndexes(chunkSearchIndexName)
        .toArray()
    )[0] as Document | undefined;

  it("adds the keyword index: English text, with kind, audiences and source as filters", async () => {
    const db = await freshDatabase("chunk_search", migrations);
    const index = await searchIndex(db);
    expect(index).toBeDefined();
    expect(definitionCovers(index!.latestDefinition, chunkSearchIndexDefinition)).toBe(true);
    expect(index!.latestDefinition).toMatchObject({
      mappings: {
        dynamic: false,
        fields: {
          text: { type: "string", analyzer: "lucene.english" },
          kind: { type: "token" },
          audiences: { type: "token" },
          sourceId: { type: "objectId" },
        },
      },
    });
  });

  it("leaves a matching index alone and puts a changed one back", async () => {
    const db = await freshDatabase("chunk_search_again", migrations);
    const chunks = db.admin.collection(collections.knowledgeChunks);
    const update = vi.spyOn(chunks.constructor.prototype, "updateSearchIndex");
    try {
      await chunkSearchIndexMigration.up(db.admin);
      expect(update).not.toHaveBeenCalled();

      await chunks.updateSearchIndex(chunkSearchIndexName, {
        mappings: { dynamic: false, fields: { text: { type: "string" } } },
      });
      await vi.waitFor(
        async () =>
          expect(
            definitionCovers((await searchIndex(db))!.latestDefinition, chunkSearchIndexDefinition),
          ).toBe(false),
        { timeout: 30_000, interval: 250 },
      );
      update.mockClear();
      await chunkSearchIndexMigration.up(db.admin);
      expect(update).toHaveBeenCalledTimes(1);
      expect(
        definitionCovers((await searchIndex(db))!.latestDefinition, chunkSearchIndexDefinition),
      ).toBe(true);
    } finally {
      update.mockRestore();
    }
  });

  it("compares only the keys it sets, so the server's own defaults are no change", () => {
    const stored = {
      analyzer: "lucene.english",
      searchAnalyzer: "lucene.english",
      mappings: {
        dynamic: false,
        fields: {
          text: { type: "string", analyzer: "lucene.english", indexOptions: "offsets" },
          kind: { type: "token", normalizer: "none" },
          audiences: { type: "token" },
          sourceId: { type: "objectId" },
        },
      },
    };
    expect(definitionCovers(stored, chunkSearchIndexDefinition)).toBe(true);
    const withoutAudiences = structuredClone(stored) as { mappings: { fields: Document } };
    delete withoutAudiences.mappings.fields.audiences;
    expect(definitionCovers(withoutAudiences, chunkSearchIndexDefinition)).toBe(false);
    expect(
      definitionCovers({ ...stored, analyzer: "lucene.standard" }, chunkSearchIndexDefinition),
    ).toBe(false);
    expect(definitionCovers(null, chunkSearchIndexDefinition)).toBe(false);
  });
});

describe("migration 16", () => {
  const vectorIndex = async (db: Awaited<ReturnType<typeof freshDatabase>>) =>
    (
      await db.admin
        .collection(collections.knowledgeChunks)
        .listSearchIndexes(chunkVectorIndexName)
        .toArray()
    )[0] as Document | undefined;

  it("adds the vector index: 384 cosine dimensions, with kind, audiences and model as filters", async () => {
    const db = await freshDatabase("chunk_vector", migrations);
    const index = await vectorIndex(db);
    expect(index).toMatchObject({ name: chunkVectorIndexName, type: "vectorSearch" });
    expect(vectorDefinitionCovers(index!.latestDefinition, chunkVectorIndexDefinition)).toBe(true);
    expect(index!.latestDefinition.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "vector",
          path: "embedding",
          numDimensions: 384,
          similarity: "cosine",
        }),
        expect.objectContaining({ type: "filter", path: "kind" }),
        expect.objectContaining({ type: "filter", path: "audiences" }),
        expect.objectContaining({ type: "filter", path: "embeddingModel" }),
      ]),
    );
  });

  it("leaves a matching index alone and makes a changed one again", async () => {
    const db = await freshDatabase("chunk_vector_again", migrations);
    const chunks = db.admin.collection(collections.knowledgeChunks);
    const drop = vi.spyOn(chunks.constructor.prototype, "dropSearchIndex");
    const create = vi.spyOn(chunks.constructor.prototype, "createSearchIndex");
    try {
      await chunkVectorIndexMigration.up(db.admin);
      expect(drop).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();

      // A drifted index, missing the audience and model filters.
      await chunks.dropSearchIndex(chunkVectorIndexName);
      await chunks.createSearchIndex({
        name: chunkVectorIndexName,
        type: "vectorSearch",
        definition: {
          fields: [
            { type: "vector", path: "embedding", numDimensions: 384, similarity: "cosine" },
            { type: "filter", path: "kind" },
          ],
        },
      });
      drop.mockClear();
      create.mockClear();
      await chunkVectorIndexMigration.up(db.admin);
      expect(drop).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
      await vi.waitFor(
        async () =>
          expect(
            vectorDefinitionCovers(
              (await vectorIndex(db))!.latestDefinition,
              chunkVectorIndexDefinition,
            ),
          ).toBe(true),
        { timeout: 30_000, interval: 250 },
      );
    } finally {
      drop.mockRestore();
      create.mockRestore();
    }
  });

  it("matches fields by path, so the same fields in another order are no change", () => {
    const fields = chunkVectorIndexDefinition.fields as Document[];
    const reordered = { fields: [...fields].reverse().map((f) => ({ ...f, extra: "default" })) };
    expect(vectorDefinitionCovers(reordered, chunkVectorIndexDefinition)).toBe(true);
    expect(
      vectorDefinitionCovers(
        { fields: fields.filter((f) => f.path !== "audiences") },
        chunkVectorIndexDefinition,
      ),
    ).toBe(false);
    expect(
      vectorDefinitionCovers(
        { fields: fields.map((f) => (f.path === "embedding" ? { ...f, numDimensions: 768 } : f)) },
        chunkVectorIndexDefinition,
      ),
    ).toBe(false);
    expect(vectorDefinitionCovers(null, chunkVectorIndexDefinition)).toBe(false);
    expect(vectorDefinitionCovers({ fields: "x" }, chunkVectorIndexDefinition)).toBe(false);
  });
});

describe("migration 17", () => {
  const day = new Date("2026-12-16T00:00:00Z");
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const hash = (n: number) => String(n).padStart(64, "0");

  it("adds questions, their words, groups, open keys and daily counts, with strict validators", async () => {
    const db = await freshDatabase("questions", migrations);
    for (const name of [
      collections.questions,
      collections.questionTexts,
      collections.questionGroups,
      collections.openKeys,
      collections.dailyAsks,
    ]) {
      const [info] = await db.admin.listCollections({ name }).toArray();
      expect((info as { options?: Document }).options).toMatchObject({
        validationLevel: "strict",
        validationAction: "error",
      });
    }
    const questions = db.root.collection<Document>(collections.questions);
    await questions.insertOne({ _id: uuid(1) as never, askedOn: day, outcome: "not_answered" });
    for (const bad of [
      { _id: (await idFactory(db.root))(), askedOn: day, outcome: "answered" },
      { _id: uuid(2), askedOn: day, outcome: "maybe" },
      { _id: uuid(3), askedOn: day, outcome: "answered", askedBy: uuid(9) },
      { _id: uuid(4), askedOn: day, outcome: "answered", text: "words" },
      { _id: uuid(10), askedOn: day, outcome: "possible", candidateIds: [] },
      { _id: uuid(11), askedOn: day, outcome: "possible", candidateIds: ["0123"] },
    ]) {
      await expect(questions.insertOne(bad as never)).rejects.toMatchObject({ code: 121 });
    }
    const texts = db.root.collection<Document>(collections.questionTexts);
    const words = { askedBy: uuid(9), text: "How many days?", askedOn: day, expiresAt: day };
    await texts.insertOne({ _id: uuid(1) as never, ...words });
    for (const bad of [{ text: "hi" }, { text: "x".repeat(301) }, { askedBy: "someone" }]) {
      await expect(
        texts.insertOne({ _id: uuid(5) as never, ...words, ...bad }),
      ).rejects.toMatchObject({ code: 121 });
    }
    const groups = db.root.collection<Document>(collections.questionGroups);
    const group = {
      state: "open",
      count: 1,
      representativeId: uuid(1),
      createdOn: day,
      updatedOn: day,
    };
    await groups.insertOne({ _id: uuid(6) as never, ...group });
    for (const bad of [
      { state: "resolved" },
      { resolvedAt: day, resolvedBy: uuid(9) },
      { count: 0 },
      { text: "words" },
    ]) {
      await expect(
        groups.insertOne({ _id: uuid(7) as never, ...group, ...bad }),
      ).rejects.toMatchObject({ code: 121 });
    }
    await groups.insertOne({
      _id: uuid(8) as never,
      ...group,
      state: "resolved",
      resolvedAt: day,
      resolvedBy: uuid(9),
    });
    const keys = db.root.collection<Document>(collections.openKeys);
    await keys.insertOne({ _id: hash(1) as never, groupId: uuid(6), expiresAt: day });
    await expect(
      keys.insertOne({ _id: hash(1) as never, groupId: uuid(8), expiresAt: day }),
    ).rejects.toMatchObject({ code: 11000 });
    await expect(
      keys.insertOne({ _id: "How many days?" as never, groupId: uuid(6), expiresAt: day }),
    ).rejects.toMatchObject({ code: 121 });
    const daily = db.root.collection<Document>(collections.dailyAsks);
    await daily.insertOne({ _id: hash(2) as never, count: 1, expiresAt: day });
    await expect(
      daily.insertOne({ _id: uuid(9) as never, count: 1, expiresAt: day }),
    ).rejects.toMatchObject({ code: 121 });
    // An audit event may name a question group.
    await expect(
      db.root.collection(collections.auditEvents).insertOne({
        at: day,
        actor: { kind: "cli" },
        action: "questions.group_resolved",
        target: { type: "question_group", id: uuid(6) },
        before: null,
        after: null,
        requestId: "r",
      }),
    ).resolves.toBeTruthy();
  });

  it("deletes words, open keys and daily counts by TTL at their expiresAt, and nothing else", async () => {
    const db = await freshDatabase("questions_ttl", migrations);
    const ttl = async (name: string) =>
      (await db.root.collection(name).indexes())
        .filter((index) => index.expireAfterSeconds !== undefined)
        .map((index) => [index.key, index.expireAfterSeconds]);
    expect(await ttl(collections.questionTexts)).toEqual([[{ expiresAt: 1 }, 0]]);
    expect(await ttl(collections.openKeys)).toEqual([[{ expiresAt: 1 }, 0]]);
    expect(await ttl(collections.dailyAsks)).toEqual([[{ expiresAt: 1 }, 0]]);
    expect(await ttl(collections.questions)).toEqual([]);
    expect(await ttl(collections.questionGroups)).toEqual([]);
    expect(
      (await db.root.collection(collections.questionTexts).indexes()).map((i) => i.name).sort(),
    ).toEqual(["_id_", "askedBy_askedOn", "askedBy_expiresAt", "expiresAt_ttl"]);
  });
});

describe("migration 18", () => {
  const uuid = "00000000-0000-4000-8000-000000000018";
  const vector = (length = 384) => storedVector(Array.from({ length }, (_, i) => (i + 1) / 1000));

  it("keeps question vectors apart, each needing its vector, model and expiry, deleted by TTL", async () => {
    const db = await freshDatabase("question_vectors", migrations);
    const vectors = db.root.collection(collections.questionVectors);
    const good = {
      _id: uuid,
      embedding: vector(),
      embeddingModel: "m",
      expiresAt: new Date(Date.now() + 86_400_000),
    };
    for (const bad of [
      { ...good, embedding: undefined },
      { ...good, embeddingModel: undefined },
      { ...good, expiresAt: undefined },
      { ...good, embedding: vector(383) },
      { ...good, embedding: Array.from({ length: 384 }, () => 0) },
      { ...good, _id: "not-a-question-id" },
      { ...good, text: "words" },
      { ...good, score: 0.9 },
    ]) {
      const document = Object.fromEntries(
        Object.entries(bad).filter(([, value]) => value !== undefined),
      );
      await expect(vectors.insertOne(document as never)).rejects.toMatchObject({ code: 121 });
    }
    await expect(vectors.insertOne(good as never)).resolves.toBeTruthy();
    expect(
      (await vectors.indexes())
        .filter((index) => index.expireAfterSeconds !== undefined)
        .map((index) => [index.key, index.expireAfterSeconds]),
    ).toEqual([[{ expiresAt: 1 }, 0]]);
    // The words keep their own shape: no vector beside them.
    await expect(
      db.root.collection(collections.questionTexts).insertOne({
        _id: uuid,
        askedBy: uuid,
        text: "words",
        askedOn: new Date(),
        expiresAt: new Date(),
        embedding: vector(),
      } as never),
    ).rejects.toMatchObject({ code: 121 });
  });

  it("adds the vector index: 384 cosine dimensions, filtered by model and expiry", async () => {
    const db = await freshDatabase("question_vector_index", migrations);
    const [index] = (await db.admin
      .collection(collections.questionVectors)
      .listSearchIndexes(questionVectorIndexName)
      .toArray()) as Document[];
    expect(index).toMatchObject({ name: questionVectorIndexName, type: "vectorSearch" });
    expect(vectorDefinitionCovers(index!.latestDefinition, questionVectorIndexDefinition)).toBe(
      true,
    );
    expect(index!.latestDefinition.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "vector",
          path: "embedding",
          numDimensions: 384,
          similarity: "cosine",
        }),
        expect.objectContaining({ type: "filter", path: "embeddingModel" }),
        expect.objectContaining({ type: "filter", path: "expiresAt" }),
      ]),
    );
    expect(
      (await db.admin.collection(collections.knowledgeChunks).listSearchIndexes().toArray()).map(
        (found) => found.name,
      ),
    ).not.toContain(questionVectorIndexName);
  });
});

describe("migration 19", () => {
  it("indexes open keys by group, so resolving a group finds its key without a scan", async () => {
    const db = await freshDatabase("open_key_group", migrations);
    const keys = db.root.collection(collections.openKeys);
    expect((await keys.indexes()).map((index) => [index.name, index.key]).sort()).toEqual([
      ["_id_", { _id: 1 }],
      ["expiresAt_ttl", { expiresAt: 1 }],
      ["groupId", { groupId: 1 }],
    ]);
    const groupId = "00000000-0000-4000-8000-000000000019";
    await keys.insertOne({
      _id: "a".repeat(64),
      groupId,
      expiresAt: new Date(Date.now() + 86_400_000),
    } as never);
    const plan = await keys.find({ groupId }).explain("queryPlanner");
    expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain('"indexName":"groupId"');
  });
});

describe("migration 20", () => {
  const day = new Date("2026-12-18T00:00:00Z");
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  it("keeps every existing question valid, and lets only an answered one keep citations and a helpful flag", async () => {
    const db = await freshDatabase(
      "answer_records",
      migrations.filter((migration) => migration.id < 20),
    );
    const newId = await idFactory(db.root);
    const faqId = newId();
    const questions = db.root.collection<Document>(collections.questions);
    const before = [
      { _id: uuid(1), askedOn: day, outcome: "answered", faqId },
      { _id: uuid(2), askedOn: day, outcome: "possible", candidateIds: [faqId] },
      { _id: uuid(3), askedOn: day, outcome: "not_answered", groupId: uuid(90) },
      { _id: uuid(4), askedOn: day, outcome: "sent_to_hr", groupId: uuid(90) },
    ];
    await questions.insertMany(before as never);
    await expect(
      applyMigrations(
        db.admin,
        migrations.filter((migration) => migration.id <= 20),
      ),
    ).resolves.toEqual({ applied: [20] });
    expect(await questions.find({}, { sort: { _id: 1 } }).toArray()).toEqual(before);

    const faq = { kind: "faq", faqId, version: 3 };
    const section = (sectionId: string) => ({
      kind: "policy_section",
      policyId: newId(),
      versionId: newId(),
      sectionId,
    });
    const answered = { askedOn: day, outcome: "answered", faqId };
    const good = [
      { ...answered, citations: [faq] },
      { ...answered, citations: [faq, section("0123456789abcdef"), section("fedcba9876543210")] },
      { ...answered, citations: [faq], helpful: true, helpfulOn: day },
      { ...answered, helpful: false, helpfulOn: day },
    ];
    for (const [index, document] of good.entries()) {
      await expect(
        questions.insertOne({ _id: uuid(10 + index), ...document } as never),
      ).resolves.toBeTruthy();
    }
    const many = Array.from({ length: 21 }, (_, index) =>
      section(index.toString(16).padStart(16, "0")),
    );
    for (const [index, bad] of [
      { ...answered, text: "words" },
      { ...answered, askedBy: uuid(9) },
      { ...answered, score: 0.9 },
      { ...answered, band: "high" },
      { ...answered, citations: [] },
      { ...answered, citations: [section("0123456789abcdef")] },
      { ...answered, citations: [faq, faq] },
      { ...answered, citations: [faq, { ...section("0123456789abcdef"), text: "quoted" }] },
      { ...answered, citations: [faq, { ...section("0123456789abcdef"), sectionId: "s1" }] },
      { ...answered, citations: [{ ...faq, version: 0 }] },
      { ...answered, citations: [{ ...faq, faqId: "not-an-id" }] },
      { ...answered, citations: [faq, ...many] },
      { ...answered, helpful: true },
      { ...answered, helpfulOn: day },
      { ...answered, helpful: "yes", helpfulOn: day },
      { askedOn: day, outcome: "not_answered", citations: [faq] },
      { askedOn: day, outcome: "sent_to_hr", helpful: true, helpfulOn: day },
      { askedOn: day, outcome: "possible", candidateIds: [faqId], citations: [faq] },
    ].entries()) {
      await expect(
        questions.insertOne({ _id: uuid(30 + index), ...bad } as never),
      ).rejects.toMatchObject({ code: 121 });
    }
  });
});

describe("migration 21", () => {
  it("indexes questions by FAQ and day, so HR's count of older answers does not scan", async () => {
    const db = await freshDatabase("question_faq_index", migrations);
    const questions = db.root.collection(collections.questions);
    expect((await questions.indexes()).map((index) => [index.name, index.key]).sort()).toEqual([
      ["_id_", { _id: 1 }],
      ["askedOn_outcome", { askedOn: 1, outcome: 1 }],
      ["faqId_askedOn", { faqId: 1, askedOn: 1 }],
      ["faqId_helpful_helpfulOn", { faqId: 1, helpful: 1, helpfulOn: 1 }],
      ["groupId", { groupId: 1 }],
    ]);
    const faqId = (await idFactory(db.root))();
    // The aggregate HR's count runs, as it runs it: its match must use the index, never a scan.
    const plan = JSON.stringify(
      await questions
        .aggregate(staleAnswerPipeline([faqId as never], new Date("2026-09-19T00:00:00Z")))
        .explain("queryPlanner"),
    );
    expect(plan).toContain('"indexName":"faqId_askedOn"');
    expect(plan).not.toContain("COLLSCAN");
  });
});

describe("migration 22", () => {
  it("indexes questions by day and outcome, and by FAQ and yes or no for those with one", async () => {
    const db = await freshDatabase("analytics_indexes", migrations);
    const questions = db.root.collection(collections.questions);
    const indexes = await questions.indexes();
    const named = (name: string) => indexes.find((index) => index.name === name);
    expect(named("askedOn_outcome")?.key).toEqual({ askedOn: 1, outcome: 1 });
    expect(named("askedOn_outcome")?.partialFilterExpression).toBeUndefined();
    expect(named("faqId_helpful_helpfulOn")?.key).toEqual({ faqId: 1, helpful: 1, helpfulOn: 1 });
    expect(named("faqId_helpful_helpfulOn")?.partialFilterExpression).toEqual({
      helpful: { $exists: true },
    });
  });

  it("changes nothing when applied again, and leaves existing records valid", async () => {
    const db = await freshDatabase(
      "analytics_indexes_again",
      migrations.filter((migration) => migration.id <= 21),
    );
    const questions = db.root.collection(collections.questions);
    const faqId = (await idFactory(db.root))();
    const before = [
      { _id: randomUUID(), askedOn: new Date("2026-10-05T00:00:00Z"), outcome: "not_answered" },
      {
        _id: randomUUID(),
        askedOn: new Date("2026-10-05T00:00:00Z"),
        outcome: "answered",
        faqId,
        helpful: false,
        helpfulOn: new Date("2026-10-06T00:00:00Z"),
      },
    ];
    await questions.insertMany(before as never);
    await expect(applyMigrations(db.admin, migrations)).resolves.toEqual({
      applied: [22, 23, 24, 25, 26, 27, 28, 29],
    });
    await expect(applyMigrations(db.admin, migrations)).resolves.toEqual({ applied: [] });
    await analyticsIndexesMigration.up(db.root);
    expect((await questions.indexes()).map((index) => index.name).sort()).toEqual([
      "_id_",
      "askedOn_outcome",
      "faqId_askedOn",
      "faqId_helpful_helpfulOn",
      "groupId",
    ]);
    expect(await questions.find({}, { sort: { outcome: -1 } }).toArray()).toEqual(
      [...before].sort((a, b) => b.outcome.localeCompare(a.outcome)),
    );
    // A record passes the collection's validator after the migration as before it.
    await questions.updateOne(
      { _id: before[0]!._id as never },
      { $set: { outcome: "sent_to_hr" } },
    );
  });
});

describe("migration 23", () => {
  const day = new Date("2026-12-22T00:00:00Z");
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const key = (n: number) => String(n).padStart(32, "0");
  const refused = { code: 121 };
  const duplicate = { code: 11000 };

  it("adds forms and their versions, with strict validators and unique slugs and numbers", async () => {
    const db = await freshDatabase("forms", migrations);
    for (const name of [
      collections.forms,
      collections.formVersions,
      collections.requestDrafts,
      collections.requestRecords,
      collections.requestAnswers,
      collections.requestDecisions,
      collections.requestNotes,
      collections.requests,
      collections.dailyCounts,
      collections.requestEvents,
    ]) {
      const [info] = await db.admin.listCollections({ name }).toArray();
      expect((info as { options?: Document }).options).toMatchObject({
        validationLevel: "strict",
        validationAction: "error",
      });
    }
    const newId = await idFactory(db.root);
    const id = () => newId() as never;
    const forms = db.root.collection<Document>(collections.forms);
    const formId = id();
    const form = {
      slug: "leave-request",
      status: "active",
      current: { versionId: id(), number: 1 },
      createdAt: day,
      updatedAt: day,
    };
    await forms.insertOne({ _id: formId, ...form });
    await expect(forms.insertOne({ _id: id(), ...form })).rejects.toMatchObject(duplicate);
    for (const bad of [
      { slug: "Leave" },
      { slug: "leave--request" },
      { slug: "../admin" },
      { slug: "leave\n" },
      { slug: "x" },
      { status: "draft" },
      { current: { versionId: id(), number: 0 } },
    ]) {
      await expect(
        forms.insertOne({ _id: id(), ...form, slug: "other", ...bad }),
      ).rejects.toMatchObject(refused);
    }

    const versions = db.root.collection<Document>(collections.formVersions);
    const field = {
      key: "dates",
      label: "Dates",
      type: "dateRange",
      required: true,
      minDaysAhead: 1,
      maxDaysAhead: 365,
      maxSpanDays: 30,
    };
    const version = {
      formId,
      number: 1,
      title: "Leave request",
      description: "Ask for time off.",
      audiences: ["all"],
      chain: ["manager", "hr"],
      fields: [
        field,
        {
          key: "kind",
          label: "Kind of leave",
          type: "choice",
          required: true,
          options: [
            { value: "annual", label: "Annual" },
            { value: "unpaid", label: "Unpaid" },
          ],
        },
        // A window may start before today, as a change already made does.
        {
          key: "effectiveFrom",
          label: "L".repeat(120),
          type: "date",
          required: true,
          minDaysAhead: -30,
          maxDaysAhead: 90,
        },
      ],
      publishedAt: day,
    };
    await versions.insertOne({ _id: id(), ...version });
    await versions.insertOne({ _id: id(), ...version, number: 2, chain: ["hr"] });
    await expect(versions.insertOne({ _id: id(), ...version })).rejects.toMatchObject(duplicate);
    for (const bad of [
      { chain: ["hr", "manager"] },
      { chain: ["manager"] },
      { chain: [] },
      { audiences: [] },
      { audiences: ["everyone"] },
      { fields: [] },
      { fields: Array.from({ length: 21 }, (_, n) => ({ ...field, key: `field${n}` })) },
      { fields: [{ ...field, type: "file" }] },
      { fields: [{ ...field, key: "Dates" }] },
      { fields: [{ ...field, key: "$where" }] },
      { fields: [{ ...field, script: "x" }] },
      { fields: [{ ...field, label: "L".repeat(121) }] },
      { fields: [{ ...field, minDaysAhead: -367 }] },
      { fields: [{ ...field, maxDaysAhead: 731 }] },
      { fields: [{ ...field, type: "choice", options: [{ value: "only", label: "Only" }] }] },
    ]) {
      await expect(
        versions.insertOne({ _id: id(), ...version, number: 3, ...bad }),
      ).rejects.toMatchObject(refused);
    }
  });

  it("keeps drafts, outlines, answers and notes to their shapes, one draft per person and form", async () => {
    const db = await freshDatabase("request_parts", migrations);
    const newId = await idFactory(db.root);
    const id = () => newId() as never;
    const formId = id();
    const versionId = id();
    const values = {
      dates: { start: "2026-12-28", end: "2026-12-31" },
      kind: "annual",
      days: 3,
      confirmed: true,
      startOn: "2027-01-04",
    };

    const drafts = db.root.collection<Document>(collections.requestDrafts);
    const draft = {
      formId,
      formVersionId: versionId,
      ownerId: uuid(1),
      values,
      version: 1,
      submitKey: key(1),
      updatedAt: day,
      expiresAt: day,
    };
    await drafts.insertOne({ _id: uuid(10) as never, ...draft });
    await drafts.insertOne({ _id: uuid(11) as never, ...draft, ownerId: uuid(2) });
    await expect(drafts.insertOne({ _id: uuid(12) as never, ...draft })).rejects.toMatchObject(
      duplicate,
    );
    for (const bad of [
      { values: { Kind: "annual" } },
      { values: { $where: "annual" } },
      { values: { kind: { nested: "annual" } } },
      { values: { kind: ["annual"] } },
      { values: { kind: "x".repeat(2_001) } },
      { values: { dates: { start: "2026-12-28" } } },
      { values: { dates: { start: day, end: day } } },
      { values: { dates: { start: "28/12/2026", end: "2026-12-31" } } },
      { values: { startOn: day } },
      { values: Object.fromEntries(Array.from({ length: 21 }, (_, n) => [`field${n}`, "x"])) },
      { submitKey: "guessable" },
      { version: 0 },
    ]) {
      await expect(
        drafts.insertOne({ _id: uuid(13) as never, ...draft, ownerId: uuid(3), ...bad }),
      ).rejects.toMatchObject(refused);
    }

    const records = db.root.collection<Document>(collections.requestRecords);
    const record = {
      formId,
      formVersionId: versionId,
      formNumber: 1,
      requesterId: uuid(1),
      requesterPersonId: id(),
      submittedAt: day,
    };
    await records.insertOne({ _id: uuid(20) as never, ...record });
    // The outline never holds answers.
    await expect(
      records.insertOne({ _id: uuid(21) as never, ...record, values }),
    ).rejects.toMatchObject(refused);

    const answers = db.root.collection<Document>(collections.requestAnswers);
    await answers.insertOne({ _id: uuid(20) as never, values });
    await answers.insertOne({ _id: uuid(22) as never, values, expiresAt: day });
    await expect(
      answers.insertOne({ _id: uuid(23) as never, values, requesterId: uuid(1) }),
    ).rejects.toMatchObject(refused);

    const notes = db.root.collection<Document>(collections.requestNotes);
    await notes.insertOne({ _id: id(), requestId: uuid(20), note: "Dates overlap a freeze." });
    for (const bad of [{ note: "" }, { note: "x".repeat(501) }, { requestId: "20" }]) {
      await expect(
        notes.insertOne({ _id: id(), requestId: uuid(20), note: "Fine.", ...bad }),
      ).rejects.toMatchObject(refused);
    }
  });

  it("allows one decision per step, made by a person except the skip of a missing manager", async () => {
    const db = await freshDatabase("request_decisions", migrations);
    const newId = await idFactory(db.root);
    const id = () => newId() as never;
    const decisions = db.root.collection<Document>(collections.requestDecisions);
    const decision = {
      requestId: uuid(30),
      stepIndex: 0,
      stepKind: "manager",
      outcome: "approved",
      deciderId: uuid(2),
      deciderPersonId: id(),
      sawVersion: 1,
      at: day,
    };
    await decisions.insertOne({ _id: id(), ...decision });
    // A second outcome for the same step can never be written.
    await expect(
      decisions.insertOne({ _id: id(), ...decision, outcome: "rejected" }),
    ).rejects.toMatchObject(duplicate);
    await decisions.insertOne({ _id: id(), ...decision, stepIndex: 1, stepKind: "hr" });
    // The manager step of someone with no manager is skipped, naming no decider.
    const automatic = { ...decision, outcome: "skipped", deciderId: null, deciderPersonId: null };
    await decisions.insertOne({ _id: id(), ...automatic, requestId: uuid(31) });
    for (const bad of [
      { ...automatic, outcome: "approved" },
      { ...automatic, stepIndex: 1, stepKind: "hr" },
      { ...automatic, sawVersion: 2 },
      { ...decision, deciderId: null },
      { ...decision, deciderPersonId: null },
      { ...decision, outcome: "cancelled" },
      { ...decision, stepIndex: 2 },
      { ...decision, note: "reason" },
    ]) {
      await expect(
        decisions.insertOne({ _id: id(), ...bad, requestId: uuid(32) }),
      ).rejects.toMatchObject(refused);
    }
  });

  it("keeps a request consistent: a pending one is at a step, an ended one says when", async () => {
    const db = await freshDatabase("requests", migrations);
    const newId = await idFactory(db.root);
    const id = () => newId() as never;
    const requests = db.root.collection<Document>(collections.requests);
    const pending = {
      formId: id(),
      formVersionId: id(),
      chain: ["manager", "hr"],
      requesterId: uuid(1),
      requesterPersonId: id(),
      state: "pending",
      step: 0,
      currentKind: "manager",
      steps: [
        { kind: "manager", state: "pending" },
        { kind: "hr", state: "waiting" },
      ],
      submitKey: key(1),
      version: 1,
      submittedAt: day,
      updatedAt: day,
    };
    await requests.insertOne({ _id: uuid(40) as never, ...pending });
    // One request per requester and submit key.
    await expect(requests.insertOne({ _id: uuid(41) as never, ...pending })).rejects.toMatchObject(
      duplicate,
    );
    const ended = {
      ...pending,
      submitKey: key(2),
      state: "approved",
      step: null,
      currentKind: null,
      steps: [
        { kind: "manager", state: "approved" },
        { kind: "hr", state: "approved" },
      ],
      finalAt: day,
    };
    await requests.insertOne({ _id: uuid(42) as never, ...ended });
    const endedWithoutTime = Object.fromEntries(
      Object.entries(ended).filter(([field]) => field !== "finalAt"),
    );
    for (const bad of [
      { ...pending, finalAt: day },
      { ...pending, step: null },
      { ...pending, currentKind: null },
      endedWithoutTime,
      { ...ended, step: 1 },
      { ...ended, currentKind: "hr" },
      { ...pending, state: "cancelled" },
      { ...pending, chain: ["hr", "hr"] },
      { ...pending, steps: [] },
      { ...pending, values: { kind: "annual" } },
    ]) {
      await expect(
        requests.insertOne({ _id: uuid(43) as never, ...bad, submitKey: key(3) }),
      ).rejects.toMatchObject(refused);
    }

    const events = db.root.collection<Document>(collections.requestEvents);
    await events.insertOne({ requestRef: uuid(40), kind: "submitted", at: day });
    await events.insertOne({
      requestRef: uuid(40),
      kind: "step_decided",
      stepKind: "manager",
      at: day,
    });
    // The outbox holds ids and kinds, never answers.
    for (const bad of [{ kind: "edited" }, { values: { kind: "annual" } }, { requestId: "r" }]) {
      await expect(
        events.insertOne({ requestRef: uuid(40), kind: "submitted", at: day, ...bad }),
      ).rejects.toMatchObject(refused);
    }

    const daily = db.root.collection<Document>(collections.dailyCounts);
    await daily.insertOne({ _id: "a".repeat(64) as never, count: 1, expiresAt: day });
    await expect(
      daily.insertOne({ _id: uuid(1) as never, count: 1, expiresAt: day }),
    ).rejects.toMatchObject(refused);
  });

  it("indexes the queues and lookups, and deletes by TTL only drafts, answers, notes and counts", async () => {
    const db = await freshDatabase(
      "request_indexes",
      migrations.filter((migration) => migration.id <= 23),
    );
    const names = async (name: string) =>
      (await db.root.collection(name).indexes()).map((index) => index.name).sort();
    const ttl = async (name: string) =>
      (await db.root.collection(name).indexes())
        .filter((index) => index.expireAfterSeconds !== undefined)
        .map((index) => [index.key, index.expireAfterSeconds]);
    for (const name of [
      collections.requestDrafts,
      collections.requestAnswers,
      collections.requestNotes,
      collections.dailyCounts,
    ]) {
      expect(await ttl(name)).toEqual([[{ expiresAt: 1 }, 0]]);
    }
    for (const name of [
      collections.forms,
      collections.formVersions,
      collections.requestRecords,
      collections.requestDecisions,
      collections.requests,
      collections.requestEvents,
    ]) {
      expect(await ttl(name)).toEqual([]);
    }
    expect(await names(collections.forms)).toEqual(["_id_", "slug_unique"]);
    expect(await names(collections.formVersions)).toEqual(["_id_", "formId_number"]);
    expect(await names(collections.requestDrafts)).toEqual([
      "_id_",
      "expiresAt_ttl",
      "ownerId_formId",
    ]);
    expect(await names(collections.requestNotes)).toEqual(["_id_", "expiresAt_ttl", "requestId"]);
    expect(await names(collections.requestDecisions)).toEqual([
      "_id_",
      "deciderPersonId_at",
      "requestId_stepIndex",
    ]);
    expect(await names(collections.requests)).toEqual([
      "_id_",
      "currentKind_requesterPersonId_submittedAt",
      "currentKind_submittedAt",
      "requesterId_submitKey",
      "requesterId_submittedAt",
      "requesterPersonId_submittedAt",
      "state_submittedAt",
    ]);
    expect(await names(collections.requestRecords)).toEqual(["_id_"]);
    expect(await names(collections.requestEvents)).toEqual(["_id_"]);
  });

  it("lets an audit event name a request or a form, keeps older events valid, and changes nothing again", async () => {
    const db = await freshDatabase(
      "requests_audit",
      migrations.filter((migration) => migration.id <= 22),
    );
    const audit = db.root.collection(collections.auditEvents);
    const event = (type: string, id: unknown) => ({
      at: day,
      actor: { kind: "cli" },
      action: "forms.published",
      target: { type, id },
      before: null,
      after: null,
      requestId: "r",
    });
    await expect(audit.insertOne(event("request", uuid(40)))).rejects.toMatchObject(refused);
    await audit.insertOne(event("question_group", uuid(6)));

    await expect(applyMigrations(db.admin, migrations)).resolves.toEqual({
      applied: [23, 24, 25, 26, 27, 28, 29],
    });
    await expect(applyMigrations(db.admin, migrations)).resolves.toEqual({ applied: [] });
    await formsAndRequestsMigration.up(db.root);

    await audit.insertOne(event("request", uuid(40)));
    await audit.insertOne(event("form", (await idFactory(db.root))()));
    await audit.insertOne(event("question_group", uuid(7)));
    await expect(audit.insertOne(event("draft", uuid(40)))).rejects.toMatchObject(refused);
    expect(await audit.countDocuments()).toBe(4);
  });
});

describe("migration 25", () => {
  const requestIndexes = async (db: Db) =>
    (await db.collection(collections.requests).indexes())
      .map((index) => [index.name, index.key])
      .sort();
  const queueIndexes = (names: string[]) =>
    names.filter((name) => name.startsWith("currentKind_submittedAt"));

  /** The database as the migration sees it, except that dropping an index stops the run. */
  function stoppedBeforeTheDrop(db: Db): Db {
    const bound = <T extends object>(target: T, value: unknown) =>
      typeof value === "function" ? value.bind(target) : value;
    return new Proxy(db, {
      get(target, property) {
        if (property !== "collection") return bound(target, Reflect.get(target, property));
        return (name: string) => {
          const collection = target.collection(name);
          return new Proxy(collection, {
            get(inner, key) {
              if (key === "dropIndex") {
                return async () => {
                  throw new Error("stopped");
                };
              }
              return bound(inner, Reflect.get(inner, key));
            },
          });
        };
      },
    });
  }

  it("replaces HR's queue index with one holding the id tie-break, and changes nothing again", async () => {
    const db = await freshDatabase("request_queue_index", migrations);
    const after = await requestIndexes(db.admin);
    expect(after).toContainEqual([
      requestQueueIndexName,
      { currentKind: 1, submittedAt: 1, _id: 1 },
    ]);
    expect(queueIndexes(after.map(([name]) => String(name)))).toEqual([requestQueueIndexName]);
    await requestQueueIndexMigration.up(db.admin);
    expect(await requestIndexes(db.admin)).toEqual(after);
  });

  it("creates the new index before dropping the old, and finishes when run after a stop between", async () => {
    const db = await freshDatabase(
      "request_queue_resume",
      migrations.filter((migration) => migration.id <= 24),
    );
    const names = async () =>
      queueIndexes((await requestIndexes(db.admin)).map(([name]) => String(name)));
    expect(await names()).toEqual(["currentKind_submittedAt"]);

    await expect(requestQueueIndexMigration.up(stoppedBeforeTheDrop(db.admin))).rejects.toThrow(
      "stopped",
    );
    // Stopped between the two: both are there, so the queue was never without one.
    expect(await names()).toEqual(["currentKind_submittedAt", requestQueueIndexName]);

    await expect(applyMigrations(db.admin, migrations)).resolves.toEqual({
      applied: [25, 26, 27, 28, 29],
    });
    expect(await names()).toEqual([requestQueueIndexName]);
    expect(await recordedIds(db.admin)).toContain(25);
  });
});

describe("the migration runner", () => {
  it("applies pending migrations in order and records each one", async () => {
    const db = await freshDatabase("in_order");
    const calls: number[] = [];

    await expect(
      applyMigrations(db.admin, [tracked(1, calls), tracked(2, calls), tracked(5, calls)]),
    ).resolves.toEqual({ applied: [1, 2, 5] });
    expect(calls).toEqual([1, 2, 5]);
    expect(await recordedIds(db.admin)).toEqual([1, 2, 5]);
  });

  it.each([
    ["out of order", [2, 1]],
    ["duplicated", [1, 1]],
    ["not positive integers", [0]],
  ])("refuses ids that are %s before running anything", async (_case, ids) => {
    const db = await freshDatabase("bad_ids");
    const calls: number[] = [];

    await expect(
      applyMigrations(
        db.admin,
        ids.map((id) => tracked(id, calls)),
      ),
    ).rejects.toThrow(/strictly increasing/);
    expect(calls).toEqual([]);
  });

  it("stops at the first failure, records nothing for it, and retries from there", async () => {
    const db = await freshDatabase("failure");
    const calls: number[] = [];

    await expect(
      applyMigrations(db.admin, [
        tracked(1, calls),
        tracked(2, calls, { fail: true }),
        tracked(3, calls),
      ]),
    ).rejects.toThrow(/Migration 2 \(migration 2\) failed/);
    expect(calls).toEqual([1, 2]);
    expect(await recordedIds(db.admin)).toEqual([1]);

    await expect(
      applyMigrations(db.admin, [tracked(1, calls), tracked(2, calls), tracked(3, calls)]),
    ).resolves.toEqual({ applied: [2, 3] });
    expect(await recordedIds(db.admin)).toEqual([1, 2, 3]);
  });

  it("refuses a database that records a migration the code does not have", async () => {
    const db = await freshDatabase("unknown_id");
    const calls: number[] = [];
    await db.admin
      .collection(collections.schemaMigrations)
      .insertOne({ _id: 99 as never, name: "from newer code", appliedAt: new Date() });

    await expect(applyMigrations(db.admin, [tracked(1, calls)])).rejects.toThrow(
      /records migration 99 .*which this code does not have/,
    );
    expect(calls).toEqual([]);
  });

  it("refuses a recorded migration whose name changed", async () => {
    const db = await freshDatabase("renamed");
    const calls: number[] = [];
    await applyMigrations(db.admin, [tracked(1, calls, { name: "original name" })]);

    await expect(
      applyMigrations(db.admin, [tracked(1, calls, { name: "edited name" }), tracked(2, calls)]),
    ).rejects.toThrow(/must not be renamed or edited/);
    expect(calls).toEqual([1]);
  });

  it("serialises concurrent runners so each migration runs exactly once", async () => {
    const db = await freshDatabase("concurrent");
    const calls: number[] = [];
    const list = [tracked(1, calls, { delayMs: 100 }), tracked(2, calls, { delayMs: 100 })];
    const second = await db.connectAdmin();

    const results = await Promise.all([
      applyMigrations(db.admin, list, { lockPollMs: 20 }),
      applyMigrations(second, list, { lockPollMs: 20 }),
    ]);

    expect(calls).toEqual([1, 2]);
    expect(results.map((result) => result.applied).sort()).toEqual([[], [1, 2]]);
    expect(await recordedIds(db.admin)).toEqual([1, 2]);
  });

  it("waits for a held lock and gives up after its timeout without running anything", async () => {
    const db = await freshDatabase("held_lock");
    const calls: number[] = [];
    const locks = db.admin.collection(collections.schemaMigrationLocks);
    await locks.insertOne({
      _id: "migrations" as never,
      owner: "another runner",
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(
      applyMigrations(db.admin, [tracked(1, calls)], { lockTimeoutMs: 300, lockPollMs: 50 }),
    ).rejects.toThrow(/holds the lock/);
    expect(calls).toEqual([]);
    expect(await locks.findOne({})).toMatchObject({ owner: "another runner" });
  });

  it("takes over an expired lock left by a crashed runner and releases it afterwards", async () => {
    const db = await freshDatabase("stale_lock");
    const calls: number[] = [];
    const locks = db.admin.collection(collections.schemaMigrationLocks);
    await locks.insertOne({
      _id: "migrations" as never,
      owner: "crashed runner",
      expiresAt: new Date(Date.now() - 1_000),
    });

    await expect(applyMigrations(db.admin, [tracked(1, calls)])).resolves.toEqual({
      applied: [1],
    });
    expect(await locks.countDocuments()).toBe(0);
  });

  it("never releases a lock that another runner has since taken over", async () => {
    const db = await freshDatabase("lock_owner");
    const locks = db.admin.collection(collections.schemaMigrationLocks);
    const takenOver: Migration = {
      id: 1,
      name: "lock taken over while running",
      async up() {
        await locks.updateOne({ _id: "migrations" as never }, { $set: { owner: "successor" } });
      },
    };

    // The run notices it lost the lock and records nothing, and it leaves the successor's lock.
    await expect(applyMigrations(db.admin, [takenOver])).rejects.toThrow(/Lost the migration lock/);
    expect(await locks.findOne({})).toMatchObject({ owner: "successor" });
    expect(await db.root.collection(collections.schemaMigrations).countDocuments()).toBe(0);
  });
});

describe("tightening a validator", () => {
  const loose = { bsonType: "object" };
  const strict = {
    bsonType: "object",
    required: ["_id", "title"],
    properties: { _id: { bsonType: "objectId" }, title: { bsonType: "string" } },
  };

  it("fails when existing documents violate it, and restores the previous validator", async () => {
    const db = await freshDatabase("tighten");
    const list: Migration[] = [
      {
        id: 1,
        name: "loose",
        up: (target) => ensureCollection(target, collections.exampleItems, loose),
      },
    ];
    await applyMigrations(db.admin, list);
    await db.root.collection(collections.exampleItems).insertOne({ title: 42 });

    await expect(
      applyMigrations(db.admin, [
        ...list,
        {
          id: 2,
          name: "strict",
          up: (target) => ensureCollection(target, collections.exampleItems, strict),
        },
      ]),
    ).rejects.toThrow(/Migration 2 \(strict\) failed/);

    const [info] = await db.admin.listCollections({ name: collections.exampleItems }).toArray();
    expect((info as { options: Document }).options.validator).toEqual({ $jsonSchema: loose });
    expect(await recordedIds(db.admin)).toEqual([1]);
  });

  it("applies when every existing document satisfies it", async () => {
    const db = await freshDatabase("tighten_ok");
    await applyMigrations(db.admin, [
      { id: 1, name: "loose", up: (t) => ensureCollection(t, collections.exampleItems, loose) },
    ]);
    await db.root.collection(collections.exampleItems).insertOne({ title: "fine" });

    await applyMigrations(db.admin, [
      { id: 1, name: "loose", up: (t) => ensureCollection(t, collections.exampleItems, loose) },
      { id: 2, name: "strict", up: (t) => ensureCollection(t, collections.exampleItems, strict) },
    ]);

    await expect(
      db.root.collection(collections.exampleItems).insertOne({ title: 7 }),
    ).rejects.toMatchObject({ code: 121 });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
