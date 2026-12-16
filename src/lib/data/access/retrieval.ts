import "server-only";

import type { Document, ObjectId } from "mongodb";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { readAccessData, type Capabilities } from "../internal/policy";
import { isVectorOf, vectorFilter, type Embedder } from "../internal/embeddings";
import { chunkSearchIndexName } from "../internal/migrations/0015-chunk-search-index";
import { chunkVectorIndexName } from "../internal/migrations/0016-chunk-vector-index";
import { readerAudiences } from "./audiences";
import { readTimeLimitMs } from "./read-limits";

/*
 * Keyword and vector search over the searchable chunks. The viewer's audiences, from the rule FAQs use, are
 * a filter inside the search itself, so a chunk the viewer may not read is never scored or
 * returned. A chunk is only a pointer to its source: an FAQ hit is answered from the FAQ's current
 * record, read again with the FAQ module's own conditions, and a policy hit from the section of
 * the version the policy publishes now. So a phrasing's words, which may be how one employee put a
 * question, are never shown to anyone, and nothing older than the source is shown either.
 *
 * Vector search finds chunks by meaning: the question is embedded by the same model as the stored
 * vectors, and the search's own filter keeps to searchable kinds, that model's vectors and the
 * viewer's audiences, so nothing else is ever scored. Its score is the cosine similarity, 0 to 1.
 */

export type FaqResult = {
  kind: "faq";
  id: string;
  question: string;
  answer: string;
  score: number;
};

export type PolicySectionResult = {
  kind: "policy_section";
  id: string;
  slug: string;
  title: string;
  sectionId: string;
  heading: string;
  body: string;
  score: number;
};

export type SearchResult = FaqResult | PolicySectionResult;

/** The most results a search returns. */
export const searchResultLimit = 5;
/** The shortest and longest question searched, in characters, after spaces are collapsed. */
export const questionLength = { min: 3, max: 300 } as const;
/** Chunks read from the index before they are grouped by source. */
const candidateLimit = 20;
/** Vectors compared before the nearest are kept: more than are kept, for better recall. */
const vectorCandidates = 150;
/** Nearest chunks kept by a vector search before they are grouped by source. */
const vectorLimit = 25;

const readable = { status: { $in: ["active", "needs_review"] } };

type Hit = { kind: string; sourceId: ObjectId; key: string; score: number };

/** The question as searched, or null when it is too short or too long to search. */
function searchableQuestion(question: unknown): string | null {
  if (typeof question !== "string") return null;
  const words = question.replace(/\s+/g, " ").trim();
  return words.length >= questionLength.min && words.length <= questionLength.max ? words : null;
}

/**
 * The best hit of each source, best first, at most `limit`: an FAQ's answer and phrasings are one
 * result, and so is each policy section.
 */
function bestPerSource(hits: readonly Hit[], limit: number = searchResultLimit): Hit[] {
  const best = new Map<string, Hit>();
  for (const hit of hits) {
    const key =
      hit.kind === "policy_section"
        ? `policy:${String(hit.sourceId)}:${hit.key}`
        : `faq:${String(hit.sourceId)}`;
    const kept = best.get(key);
    if (!kept || hit.score > kept.score) best.set(key, hit);
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

/** The FAQs and policy sections that best match `question` among those the viewer may read. */
export async function keywordSearch(
  caps: Capabilities,
  question: unknown,
): Promise<SearchResult[]> {
  // First, so an object that was not resolved is refused whatever the question.
  const audiences = readerAudiences(caps);
  const words = searchableQuestion(question);
  if (words === null) return [];

  return readAccessData(async () => {
    const db = getDatabase();
    const filter: Document[] = [
      { in: { path: "kind", value: ["policy_section", "faq_answer", "faq_phrasing"] } },
    ];
    if (audiences) filter.push({ in: { path: "audiences", value: audiences } });
    const hits = (await db
      .collection(collections.knowledgeChunks)
      .aggregate(
        [
          {
            $search: {
              index: chunkSearchIndexName,
              compound: { must: [{ text: { query: words, path: "text" } }], filter },
            },
          },
          { $limit: candidateLimit },
          // Only what points at the source leaves the database: never a chunk's text.
          {
            $project: { _id: 0, kind: 1, sourceId: 1, key: 1, score: { $meta: "searchScore" } },
          },
        ],
        { maxTimeMS: readTimeLimitMs },
      )
      .toArray()) as Hit[];

    return resultsFor(bestPerSource(hits), audiences);
  });
}

/**
 * The chunks nearest in meaning to `question`, among those the viewer may read, as `embedder`'s
 * model places them; only vectors of that model are compared.
 */
export async function vectorSearch(
  caps: Capabilities,
  question: unknown,
  embedder: Embedder,
): Promise<SearchResult[]> {
  // First, so an object that was not resolved is refused whatever the question.
  const audiences = readerAudiences(caps);
  const words = searchableQuestion(question);
  if (words === null) return [];
  const queryVector = await embedder.embedQuery(words);
  if (!isVectorOf(embedder, queryVector)) {
    throw new Error(`The ${embedder.model} embedder returned a vector of the wrong shape.`);
  }

  return readAccessData(async () => {
    const hits = (await getDatabase()
      .collection(collections.knowledgeChunks)
      .aggregate(
        [
          {
            $vectorSearch: {
              index: chunkVectorIndexName,
              path: "embedding",
              queryVector,
              numCandidates: vectorCandidates,
              limit: vectorLimit,
              filter: vectorFilter(embedder.model, audiences),
            },
          },
          // Only what points at the source leaves the database: never a chunk's text or vector.
          {
            $project: {
              _id: 0,
              kind: 1,
              sourceId: 1,
              key: 1,
              score: { $meta: "vectorSearchScore" },
            },
          },
        ],
        { maxTimeMS: readTimeLimitMs },
      )
      .toArray()) as Hit[];
    return resultsFor(bestPerSource(hits), audiences);
  });
}

/** Each hit answered from its source as members may read it now; a hit with none is dropped. */
async function resultsFor(
  best: readonly Hit[],
  audiences: string[] | null,
): Promise<SearchResult[]> {
  const [faqs, sections] = await Promise.all([
    readableFaqs(best, audiences),
    publishedSections(best),
  ]);
  return best.flatMap((hit): SearchResult[] => {
    const found =
      hit.kind === "policy_section"
        ? sections.get(`${String(hit.sourceId)}:${hit.key}`)
        : faqs.get(String(hit.sourceId));
    return found ? [{ ...found, score: hit.score }] : [];
  });
}

/** The FAQs hit, read again as the FAQ module reads them: readable, and for the viewer's audiences. */
async function readableFaqs(
  hits: readonly Hit[],
  audiences: string[] | null,
): Promise<Map<string, Omit<FaqResult, "score">>> {
  const ids = hits.filter((hit) => hit.kind !== "policy_section").map((hit) => hit.sourceId);
  if (ids.length === 0) return new Map();
  const rows = await getDatabase()
    .collection(collections.faqs)
    .find(
      { _id: { $in: ids }, ...readable, ...(audiences ? { audiences: { $in: audiences } } : {}) },
      { projection: { question: 1, answer: 1 }, maxTimeMS: readTimeLimitMs },
    )
    .toArray();
  return new Map(
    rows.map((row) => [
      String(row._id),
      {
        kind: "faq",
        id: String(row._id),
        question: String(row.question),
        answer: String(row.answer),
      },
    ]),
  );
}

/** The sections hit, as the version each policy publishes now has them. */
async function publishedSections(
  hits: readonly Hit[],
): Promise<Map<string, Omit<PolicySectionResult, "score">>> {
  const ids = hits.filter((hit) => hit.kind === "policy_section").map((hit) => hit.sourceId);
  if (ids.length === 0) return new Map();
  const db = getDatabase();
  const policies = await db
    .collection(collections.policies)
    .find(
      { _id: { $in: ids }, published: { $ne: null } },
      { projection: { slug: 1, title: 1, published: 1 }, maxTimeMS: readTimeLimitMs },
    )
    .toArray();
  const versions = await db
    .collection(collections.policyVersions)
    .find(
      { _id: { $in: policies.map((policy) => policy.published.versionId) } },
      { projection: { policyId: 1, sections: 1 }, maxTimeMS: readTimeLimitMs },
    )
    .toArray();
  const byPolicy = new Map(policies.map((policy) => [String(policy._id), policy]));
  const sections = new Map<string, Omit<PolicySectionResult, "score">>();
  for (const version of versions) {
    const policy = byPolicy.get(String(version.policyId));
    if (!policy || String(policy.published.versionId) !== String(version._id)) continue;
    for (const section of version.sections as {
      sectionId: string;
      heading: string;
      body: string;
    }[]) {
      sections.set(`${String(policy._id)}:${section.sectionId}`, {
        kind: "policy_section",
        id: String(policy._id),
        slug: String(policy.slug),
        title: String(policy.title),
        sectionId: section.sectionId,
        heading: section.heading,
        body: section.body,
      });
    }
  }
  return sections;
}

/** The keyword retriever, as the evaluation harness and later retrievers name it. */
export const keywordRetriever = { name: "keyword", search: keywordSearch } as const;

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
