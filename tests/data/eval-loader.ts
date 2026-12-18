import { randomBytes } from "node:crypto";

import { inject } from "vitest";

import type { SearchResult } from "@/lib/data/access/retrieval";
import { collections } from "@/lib/data/internal/collections";
import type { Db } from "@/lib/data/internal/connection";
import type { Embedder } from "@/lib/data/internal/embeddings";
import { createIndexer } from "@/lib/data/internal/indexer/indexer";
import { chunkSearchIndexName } from "@/lib/data/internal/migrations/0015-chunk-search-index";
import { chunkVectorIndexName } from "@/lib/data/internal/migrations/0016-chunk-vector-index";
import type { Capabilities } from "@/lib/data/internal/policy";
import { createContentService } from "@/lib/data/internal/privileged/content-service";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import { userNames } from "@/lib/data/internal/setup";

import {
  canRead,
  faqKey,
  sectionKey,
  type Asker,
  type CorpusAudience,
  type EvalSet,
} from "../eval/set";
import { addMember, addOrg, capsFor, sessionFor } from "./access/fixtures";
import { createTestDatabase, type TestDatabase } from "./support";

/*
 * Loads an evaluation set into a fresh per-run database, the way content reaches search in the
 * application: policies are created, drafted and published, and FAQs created, through the content
 * service, so each record passes the real checks; the indexer then builds the chunks, embedding
 * them when given an embedder, and loading ends once the search index (and the vector index, for
 * an embedder) holds every one. The askers are real members whose capabilities come
 * from the policy module, so a search runs exactly as theirs would.
 */

// The evaluation's view of the embeddings: tests/eval reads them through here, since only the
// data tests may import the data layer's internals.
export { loadLocalEmbedder, localModel, type Embedder } from "@/lib/data/internal/embeddings";
// The answer evaluation asks through the ask box's own steps, so it measures what a member sees.
export { runAsk, type AskDependencies } from "@/lib/data/internal/ask-runner";

export type EvalStore = {
  name: string;
  caps: Record<Asker, Capabilities>;
  /** The corpus key a search result names, or "unknown:..." for one the corpus did not load. */
  keyOf(result: SearchResult): string;
  /** Whether `asker` may read the source `key` names; an unknown key is never readable. */
  mayRead(asker: Asker, key: string): boolean;
  drop(): Promise<void>;
};

/** How long loading waits for the search index to hold every chunk. */
const indexWaitMs = 180_000;

/**
 * Refuses a database that is not a fresh evaluation database: a per-run test database made for
 * an evaluation, holding no policies, FAQs or chunks yet.
 */
export async function assertFreshEvalDatabase(name: string, root: Db): Promise<void> {
  if (!/^test_[a-z0-9_]+_eval_[0-9a-f]{8}$/.test(name)) {
    throw new Error(`${name} is not a per-run evaluation database.`);
  }
  for (const collection of [collections.policies, collections.faqs, collections.knowledgeChunks]) {
    if ((await root.collection(collection).countDocuments({}, { limit: 1 })) > 0) {
      throw new Error(`${name} already holds ${collection}; an evaluation needs a fresh database.`);
    }
  }
}

/**
 * A fresh database for `fileUrl` with `set` loaded and searchable. MONGODB_URL then points at the
 * application user of that database, so the access modules read it as the application would.
 */
export async function loadEvalStore(
  fileUrl: string,
  set: EvalSet,
  {
    embedder,
    links = {},
  }: {
    embedder?: Embedder;
    /**
     * Section keys each FAQ links to, by FAQ label. Only the answer evaluation gives them, so
     * every other evaluation loads its FAQs with no links, as before.
     */
    links?: Readonly<Record<string, readonly string[]>>;
  } = {},
): Promise<EvalStore> {
  const db = await createTestDatabase(fileUrl, { tag: "eval" });
  try {
    return await load(db, set, embedder, links);
  } catch (error) {
    await db.drop();
    throw error;
  }
}

async function load(
  db: TestDatabase,
  set: EvalSet,
  embedder: Embedder | undefined,
  links: Readonly<Record<string, readonly string[]>>,
): Promise<EvalStore> {
  const root = await db.as("root");
  await assertFreshEvalDatabase(db.name, root);
  await pointApplicationAt(db.name, root);

  const org = await addOrg(root);
  const engineering = await root.collection(collections.departments).findOne({ code: "ENG" });
  const departments: Record<CorpusAudience, string> = {
    all: "all",
    managers: "managers",
    hr: "hr",
    payroll: String(org.departmentId),
    engineering: String(engineering?._id),
  };
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  const manager = await addMember(root, org, { role: "manager" });
  const payroll = await addMember(root, org, {}, { managerId: manager.person._id });
  const elsewhere = await addMember(root, org, {}, { departmentId: engineering?._id });
  const caps: Record<Asker, Capabilities> = {
    payroll: await capsFor(sessionFor(payroll.authUserId)),
    engineering: await capsFor(sessionFor(elsewhere.authUserId)),
    manager: await capsFor(sessionFor(manager.authUserId)),
    hr: await capsFor(sessionFor(hr.authUserId)),
  };

  const contentAdmin = await db.as("contentAdmin");
  const service = createContentService({ client: contentAdmin.client, database: db.name });
  const writer = actingUser({ userId: hr.authUserId });
  const keys = new Map<string, string>();
  const audiencesOf = new Map<string, readonly CorpusAudience[]>();
  const sectionsByKey = new Map<string, { policyId: string; sectionId: string }>();

  for (const policy of set.policies) {
    const { policyId, version } = await service.createPolicy(writer, {
      slug: policy.slug,
      title: policy.title,
    });
    const draft = await service.saveDraft(writer, policyId, version, {
      title: policy.title,
      sections: policy.sections,
    });
    await service.publish(writer, policyId, draft.version, "First version");
    policy.sections.forEach((section, index) => {
      const key = sectionKey(policy.slug, section.heading);
      keys.set(`${policyId}#${draft.sectionIds[index]}`, key);
      sectionsByKey.set(key, { policyId, sectionId: draft.sectionIds[index]! });
    });
  }
  for (const [label, linked] of Object.entries(links)) {
    if (!set.faqs.some((faq) => faq.label === label)) {
      throw new Error(`The links name FAQ ${label}, which the corpus does not have.`);
    }
    for (const key of linked) {
      if (!sectionsByKey.has(key)) throw new Error(`The links name ${key}, which is not loaded.`);
    }
  }
  let sequence = 0;
  for (const faq of set.faqs) {
    const { faqId } = await service.createFaq(
      writer,
      {
        question: faq.question,
        answer: faq.answer,
        audiences: faq.audiences.map((audience) => departments[audience]),
        phrasings: faq.phrasings,
        linkedSections: (links[faq.label] ?? []).map((key) => sectionsByKey.get(key)!),
      },
      { requestId: `eval-load-${++sequence}` },
    );
    keys.set(faqId, faqKey(faq.label));
    audiencesOf.set(faqKey(faq.label), faq.audiences);
  }

  const indexerDb = await db.as("indexer");
  const indexer = createIndexer({ client: indexerDb.client, database: db.name, embedder });
  const embedFailures: unknown[] = [];
  const built = await indexer.reconcile({
    onEmbedFailure: (_ids, error) => embedFailures.push(error),
  });
  if (built.failed > 0 || built.unreadable > 0) {
    throw new Error(`The indexer could not build ${built.failed + built.unreadable} sources.`);
  }
  if (embedFailures.length > 0) throw embedFailures[0];
  await waitUntilSearchable(root);
  if (embedder) await waitUntilVectorSearchable(root, embedder);

  return {
    name: db.name,
    caps,
    keyOf: (result) =>
      keys.get(result.kind === "faq" ? result.id : `${result.id}#${result.sectionId}`) ??
      `unknown:${result.kind}:${result.id}`,
    mayRead(asker, key) {
      if (key.startsWith("policy:")) return true;
      const audiences = audiencesOf.get(key);
      return audiences !== undefined && canRead(asker, audiences);
    },
    drop: () => db.drop(),
  };
}

/** Points the application's own client at the app user of `database`, with a fresh password. */
async function pointApplicationAt(database: string, root: Db): Promise<void> {
  const password = randomBytes(18).toString("base64url");
  const server = new URL(inject("mongoRootUrl"));
  await root.command({ updateUser: userNames.app, pwd: password });
  process.env.MONGODB_URL = `mongodb://${userNames.app}:${password}@${server.host}/?directConnection=true&authSource=${database}`;
  process.env.MONGODB_DATABASE = database;
}

/** Waits until the search index holds as many chunks as the collection does. */
async function waitUntilSearchable(root: Db): Promise<void> {
  const chunks = root.collection(collections.knowledgeChunks);
  const wanted = await chunks.countDocuments();
  const deadline = Date.now() + indexWaitMs;
  for (;;) {
    const indexed = await chunks
      .aggregate([
        {
          $searchMeta: {
            index: chunkSearchIndexName,
            exists: { path: "text" },
            count: { type: "total" },
          },
        },
      ])
      .toArray()
      .then(([meta]) => Number(meta?.count?.total ?? 0))
      .catch(() => 0);
    if (indexed === wanted) return;
    if (Date.now() > deadline) {
      throw new Error(`The search index holds ${indexed} of ${wanted} chunks after waiting.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Waits until the vector index holds every chunk, each embedded by `embedder`'s model. */
async function waitUntilVectorSearchable(root: Db, embedder: Embedder): Promise<void> {
  const chunks = root.collection(collections.knowledgeChunks);
  const wanted = await chunks.countDocuments();
  const unembedded = await chunks.countDocuments({ embeddingModel: { $ne: embedder.model } });
  if (unembedded > 0) throw new Error(`${unembedded} chunks were not embedded.`);
  const probe = new Array<number>(embedder.dimensions).fill(0).map((_, i) => (i === 0 ? 1 : 0));
  const deadline = Date.now() + indexWaitMs;
  for (;;) {
    const indexed = await chunks
      .aggregate([
        {
          $vectorSearch: {
            index: chunkVectorIndexName,
            path: "embedding",
            queryVector: probe,
            numCandidates: Math.max(wanted, 1),
            limit: Math.max(wanted, 1),
            filter: { embeddingModel: { $eq: embedder.model } },
          },
        },
        { $count: "n" },
      ])
      .toArray()
      .then(([row]) => Number(row?.n ?? 0))
      .catch(() => 0);
    if (indexed === wanted) return;
    if (Date.now() > deadline) {
      throw new Error(`The vector index holds ${indexed} of ${wanted} chunks after waiting.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
