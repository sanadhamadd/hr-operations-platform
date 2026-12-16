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
 *
 * Hybrid search runs both, each with its own filters, and fuses their rankings by reciprocal rank:
 * a source scores 1 / (60 + rank) in each list that holds it. The fused best are then answered from
 * their sources exactly as the other two answer theirs, so fusion adds no way to read anything.
 */

export type FaqResult = {
  kind: "faq";
  id: string;
  question: string;
  answer: string;
  /** needs_review once a policy it links to is published again: its answer may be out of date. */
  status: "active" | "needs_review";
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
/**
 * Sources read again before the cut to `searchResultLimit`, so a source the viewer can no longer
 * read does not hide one they can; also how deep the fusion sees into each list.
 */
const sourceDepth = 20;
/** The usual reciprocal rank constant, fixed rather than tuned. */
const fusionK = 60;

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
    const key = sourceOf(hit);
    const kept = best.get(key);
    if (!kept || hit.score > kept.score) best.set(key, hit);
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

/** The source a hit points at: an FAQ, whichever of its chunks matched, or one policy section. */
function sourceOf(hit: Hit): string {
  return hit.kind === "policy_section"
    ? `policy:${String(hit.sourceId)}:${hit.key}`
    : `faq:${String(hit.sourceId)}`;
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

  return readAccessData(async () =>
    resultsFor(bestPerSource(await keywordHits(words, audiences), sourceDepth), audiences),
  );
}

/** The chunks the keyword index scores for `words`, within the audiences when any are given. */
async function keywordHits(words: string, audiences: string[] | null): Promise<Hit[]> {
  const filter: Document[] = [
    { in: { path: "kind", value: ["policy_section", "faq_answer", "faq_phrasing"] } },
  ];
  if (audiences) filter.push({ in: { path: "audiences", value: audiences } });
  return (await getDatabase()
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
  const queryVector = await questionVector(words, embedder);

  return readAccessData(async () =>
    resultsFor(
      bestPerSource(await vectorHits(queryVector, embedder, audiences), sourceDepth),
      audiences,
    ),
  );
}

/**
 * The sources both searches find best, ranked by reciprocal rank fusion of the keyword and vector
 * rankings; each list keeps its own filters, so neither scores what the viewer may not read.
 */
export async function hybridSearch(
  caps: Capabilities,
  question: unknown,
  embedder: Embedder,
): Promise<SearchResult[]> {
  // First, so an object that was not resolved is refused whatever the question.
  const audiences = readerAudiences(caps);
  const words = searchableQuestion(question);
  if (words === null) return [];
  const queryVector = await questionVector(words, embedder);

  return readAccessData(async () => {
    const [keyword, vector] = await Promise.all([
      keywordHits(words, audiences),
      vectorHits(queryVector, embedder, audiences),
    ]);
    return resultsFor(
      fused(bestPerSource(keyword, sourceDepth), bestPerSource(vector, sourceDepth)),
      audiences,
    );
  });
}

/**
 * The best sources of the two rankings by reciprocal rank fusion, at most five. Ties go to the
 * nearer vector, then to the source's key, so the order never depends on timing. The score is the
 * fused score over its highest possible, 0 to 1: 1 is first in both lists.
 */
function fused(keyword: readonly Hit[], vector: readonly Hit[]): Hit[] {
  const sources = new Map<string, { hit: Hit; score: number; similarity: number }>();
  const add = (ranking: readonly Hit[], isVector: boolean) =>
    ranking.forEach((hit, index) => {
      const key = sourceOf(hit);
      const entry = sources.get(key) ?? { hit, score: 0, similarity: -1 };
      entry.score += 1 / (fusionK + index + 1);
      if (isVector) entry.similarity = hit.score;
      sources.set(key, entry);
    });
  add(keyword, false);
  add(vector, true);
  const best = 2 / (fusionK + 1);
  return [...sources.entries()]
    .sort(
      ([keyA, a], [keyB, b]) =>
        b.score - a.score || b.similarity - a.similarity || (keyA < keyB ? -1 : 1),
    )
    .map(([, entry]) => ({ ...entry.hit, score: Math.min(1, entry.score / best) }));
}

/** The question's vector from `embedder`, refused unless it has the model's shape. */
async function questionVector(words: string, embedder: Embedder): Promise<number[]> {
  const queryVector = await embedder.embedQuery(words);
  if (!isVectorOf(embedder, queryVector)) {
    throw new Error(`The ${embedder.model} embedder returned a vector of the wrong shape.`);
  }
  return queryVector;
}

/** The chunks nearest `queryVector` among `embedder`'s vectors, within the audiences when given. */
async function vectorHits(
  queryVector: number[],
  embedder: Embedder,
  audiences: string[] | null,
): Promise<Hit[]> {
  return (await getDatabase()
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
}

/**
 * Each hit answered from its source as members may read it now, best first, at most
 * `searchResultLimit`; a hit with none is dropped before the cut.
 */
async function resultsFor(
  best: readonly Hit[],
  audiences: string[] | null,
): Promise<SearchResult[]> {
  const [faqs, sections] = await Promise.all([
    readableFaqs(best, audiences),
    publishedSections(best),
  ]);
  return best
    .flatMap((hit): SearchResult[] => {
      const found =
        hit.kind === "policy_section"
          ? sections.get(`${String(hit.sourceId)}:${hit.key}`)
          : faqs.get(String(hit.sourceId));
      return found ? [{ ...found, score: hit.score }] : [];
    })
    .slice(0, searchResultLimit);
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
      { projection: { question: 1, answer: 1, status: 1 }, maxTimeMS: readTimeLimitMs },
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
        status: row.status === "needs_review" ? "needs_review" : "active",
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
