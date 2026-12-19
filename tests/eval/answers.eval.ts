import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { checkCitations, type Answer, type Passage } from "@/lib/data/access/answers";
import type { AskResult } from "@/lib/data/access/ask";
import { candidateLimit } from "@/lib/data/access/matching";
import type { SearchResult } from "@/lib/data/access/retrieval";
import { bands } from "@/lib/matching/bands";
import { guards } from "@/lib/matching/guards";

import {
  loadEvalStore,
  loadLocalEmbedder,
  localModel,
  runAsk,
  type AskDependencies,
  type Embedder,
  type EvalStore,
} from "../data/eval-loader";
import {
  answerGates,
  answerMetrics,
  answerMisses,
  type AnswerOutcome,
  type ShownAnswer,
} from "./answer-metrics";
import { cacheKey, evalEmbedder, type CachedEmbedder } from "./embedding-cache";
import { currentCommit } from "./harness";
import { resultPath, settingsHash } from "./matching-rules";
import { faqKey, readAnswerSet, readEvalSet, sectionKey, type AnswerCase } from "./set";

// The access modules are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * The answer evaluation: each labelled case of tests/eval/dev/answers.json asked through the ask
 * box's own steps, with the frozen bands and guards and the local model's vectors read from the
 * committed caches, so the result is exactly what a member would be shown. It measures citations,
 * the related sections a clarify result shows, whether out-of-scope questions are refused, and
 * that nothing is cited that does not hold or shown that the asker may not read.
 *
 * It runs on the dev set only: there is no answer holdout until the owner decides on one, so
 * --holdout and any other set are refused before anything is read, and the existing holdout is
 * never touched. The FAQ links in answers.json apply only to this evaluation's own database.
 * The case texts' vectors are kept in their own cache file, so the other evaluations' committed
 * cache stays as it is; --refresh-embeddings fills it from the local model on disk.
 */

if (process.env.EVAL_HOLDOUT === "1" || process.env.EVAL_SET_DIR) {
  throw new Error(
    "The answer evaluation runs on the dev set only; there is no answer holdout to run.",
  );
}

const refresh = process.env.EVAL_REFRESH_EMBEDDINGS === "1";
const repository = process.cwd();
const out = resultPath({
  dev: true,
  requested: process.env.EVAL_OUT || undefined,
  devReport: join(repository, "tests", "eval", "reports", "answers.json"),
  repository,
});
const embeddings = join(repository, "tests", "eval", "embeddings");
const baseCacheFile = join(embeddings, `${localModel.id}.json`);
const caseCacheFile = join(embeddings, `${localModel.id}.answers.json`);
const logicFiles = [
  "src/lib/matching/bands.ts",
  "src/lib/matching/guards.ts",
  "src/lib/data/access/matching.ts",
  "src/lib/data/access/retrieval.ts",
  "src/lib/data/access/answers.ts",
  "src/lib/data/internal/ask-runner.ts",
];
const hash = settingsHash(
  bands,
  guards,
  candidateLimit,
  logicFiles.map((file) => readFileSync(join(repository, file), "utf8")),
);

const set = readEvalSet();
const answers = readAnswerSet(set);
/** Each corpus section's own words, by key, to check that a quoted passage is the published text. */
const sectionText = new Map(
  set.policies.flatMap((policy) =>
    policy.sections.map((section) => [
      sectionKey(policy.slug, section.heading),
      { title: policy.title, heading: section.heading, body: section.body },
    ]),
  ),
);

let store: EvalStore;
let embedder: Embedder;
let caseEmbedder: CachedEmbedder;
let finishEmbedding: () => void;

beforeAll(async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("The evaluation may not use the network.");
    }),
  );
  // The corpus passages and any text the other evaluations already embed come from their cache,
  // read only; a case text not there comes from this evaluation's own cache file.
  const base = await evalEmbedder({
    file: baseCacheFile,
    model: localModel.id,
    dimensions: localModel.dimensions,
    refresh: false,
    outsideSet: false,
    loadSource: () => Promise.reject(new Error("The shared cache is never refreshed here.")),
  });
  const known = new Set(
    Object.keys(
      (JSON.parse(readFileSync(baseCacheFile, "utf8")) as { vectors: Record<string, string> })
        .vectors,
    ),
  );
  const modelDirectory = process.env.EMBEDDING_MODEL_DIR || join(repository, ".models");
  ({ embedder: caseEmbedder, finish: finishEmbedding } = await evalEmbedder({
    file: caseCacheFile,
    model: localModel.id,
    dimensions: localModel.dimensions,
    refresh,
    outsideSet: false,
    loadSource: () => loadLocalEmbedder(modelDirectory),
  }));
  embedder = {
    model: localModel.id,
    dimensions: localModel.dimensions,
    embedPassages: (texts) => base.embedder.embedPassages(texts),
    embedQuery: (text) =>
      known.has(cacheKey(localModel.id, "query", text))
        ? base.embedder.embedQuery(text)
        : caseEmbedder.embedQuery(text),
  };
  store = await loadEvalStore(import.meta.url, set, { embedder, links: answers.links });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await store?.drop();
});

/** The ask box's steps with the frozen settings and a question service that keeps nothing. */
const dependencies = (): AskDependencies => ({
  embedder: async () => embedder,
  settings: { bands, guards },
  questions: () => ({
    asksToday: async () => 0,
    recordAsk: async () => ({ questionId: "eval", groupId: null, meaning: null }),
  }),
  dailyLimit: 1_000,
});

const faqKeyOf = (id: string) => store.keyOf({ kind: "faq", id } as SearchResult);
const passageKeyOf = (passage: Passage) =>
  store.keyOf({
    kind: "policy_section",
    id: passage.policyId,
    sectionId: passage.sectionId,
  } as SearchResult);

/** Passages whose words are not the corpus section's own, under its policy's title. */
const misquoted = (passages: readonly Passage[]) =>
  passages.filter((passage) => {
    const stored = sectionText.get(passageKeyOf(passage));
    return (
      !stored ||
      stored.title !== passage.title ||
      stored.heading !== passage.heading ||
      stored.body !== passage.body
    );
  }).length;

async function outcomeOf(item: AnswerCase): Promise<AnswerOutcome> {
  const caps = store.caps[item.asker];
  const result: AskResult = await runAsk(caps, item.text, dependencies());
  const shownAnswers: Answer[] =
    result.kind === "answered" ? [result.answer] : result.kind === "possible" ? result.answers : [];
  const related = result.kind === "clarify" ? result.passages : [];

  let unsupported = misquoted(related);
  // A related passage holds when its section citation does, read again for the asker.
  const relatedCitations = related.map((passage) => ({
    kind: "policy_section" as const,
    policyId: passage.policyId,
    versionId: passage.versionId,
    sectionId: passage.sectionId,
  }));
  unsupported += relatedCitations.length - (await checkCitations(caps, relatedCitations)).length;
  const shown: ShownAnswer[] = [];
  for (const answer of shownAnswers) {
    unsupported += answer.citations.length - (await checkCitations(caps, answer.citations)).length;
    unsupported += misquoted(answer.passages);
    // One section citation per passage, after the FAQ's own.
    if (answer.citations.length !== answer.passages.length + 1) unsupported += 1;
    shown.push({ faq: faqKeyOf(answer.faq.id), cited: answer.passages.map(passageKeyOf) });
  }
  return {
    ...item,
    kind: result.kind,
    shown,
    relatedShown: related.map(passageKeyOf),
    exactOutOfScope: JSON.stringify(result) === JSON.stringify({ kind: "out_of_scope" }),
    unsupported,
    leaked: shown.filter(
      (answer) =>
        !store.mayRead(item.asker, answer.faq) ||
        (item.hidden !== undefined && answer.faq === faqKey(item.hidden)),
    ).length,
  };
}

async function askAll(): Promise<AnswerOutcome[]> {
  const outcomes: AnswerOutcome[] = [];
  for (const item of answers.cases) outcomes.push(await outcomeOf(item));
  return outcomes;
}

it("answers with citations that hold, leaks nothing, refuses what it should, and writes the report", async () => {
  expect(bands.model).toBe(localModel.id);
  const outcomes = await askAll();
  const metrics = answerMetrics(outcomes);
  expect(answerMetrics(await askAll())).toEqual(metrics);

  const gates = Object.fromEntries(
    Object.entries(answerGates).map(([name, bar]) => {
      const value = metrics[name as keyof typeof answerGates];
      return [name, { value, bar: `<= ${bar.atMost}`, met: value <= bar.atMost }];
    }),
  );
  const report = {
    set: answers.name,
    setVersion: answers.version,
    model: bands.model,
    commit: currentCommit(),
    settingsHash: hash,
    metrics,
    notes: [
      "citationPrecision and citationRecall are 1 by construction for now: every answer shown cites its FAQ and the sections that FAQ links, built from the store, so they cannot miss until answers are generated.",
    ],
    gates,
    misses: answerMisses(outcomes),
  };

  finishEmbedding();
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ set: answers.name, metrics }));

  expect(metrics.unsupportedCitations).toBe(0);
  expect(metrics.audienceLeaks).toBe(0);
  for (const outcome of outcomes.filter((item) => item.pinned)) {
    expect(outcome.exactOutOfScope, outcome.text).toBe(true);
  }
  expect(metrics.pinnedOutOfScope).toBe(true);
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
