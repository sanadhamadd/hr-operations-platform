import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { candidateLimit, match, type MatchSettings } from "@/lib/data/access/matching";
import { vectorSearch, type SearchResult } from "@/lib/data/access/retrieval";
import { bandRules, bands } from "@/lib/matching/bands";
import { guardNames, guards, contrasts } from "@/lib/matching/guards";

import { loadEvalStore, loadLocalEmbedder, localModel, type EvalStore } from "../data/eval-loader";
import { evalEmbedder, type CachedEmbedder } from "./embedding-cache";
import { askAll, currentCommit } from "./harness";
import {
  assertFrozen,
  highFor,
  matchingGates,
  matchingMetrics,
  possibleFor,
  resultPath,
  settingsHash,
  type MatchOutcome,
} from "./matching-rules";
import { metricsFor } from "./metrics";
import { readEvalSet } from "./set";

// The access modules are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * FAQ matching over an evaluation set, with the local model's vectors read from the committed
 * cache, so the run needs neither the model nor the network: any fetch fails the run, and so does
 * a question the cache lacks. With EVAL_REFRESH_EMBEDDINGS=1 the fetched local model embeds what
 * the cache lacks, as a holdout run needs; only a dev run writes the cache back. A dev run checks that the bands still follow their rules and writes
 * tests/eval/reports/matching.json with a hash of every setting. A holdout run refuses to start
 * unless the checkout is clean and the settings still have the hash committed at HEAD, and prints and writes only metrics.
 */

const holdout = process.env.EVAL_HOLDOUT === "1";
const setDirectory = process.env.EVAL_SET_DIR || undefined;
// Any set but the committed dev set, with or without the holdout flag, gets the holdout's rules.
const dev = !holdout && !setDirectory;
const set = readEvalSet(setDirectory);
const cacheFile =
  process.env.EVAL_EMBEDDINGS ||
  join(process.cwd(), "tests", "eval", "embeddings", `${localModel.id}.json`);
const devReport = join(process.cwd(), "tests", "eval", "reports", "matching.json");
const out = resultPath({
  dev,
  requested: process.env.EVAL_OUT || undefined,
  devReport,
  repository: process.cwd(),
});
const refresh = process.env.EVAL_REFRESH_EMBEDDINGS === "1";
const logicFiles = [
  "src/lib/matching/bands.ts",
  "src/lib/matching/guards.ts",
  "src/lib/data/access/matching.ts",
  "src/lib/data/access/retrieval.ts",
];
const hash = settingsHash(
  bands,
  guards,
  candidateLimit,
  logicFiles.map((file) => readFileSync(join(process.cwd(), file), "utf8")),
);

let store: EvalStore;
let embedder: CachedEmbedder;
let finishEmbedding: () => void;

beforeAll(async () => {
  if (!dev) {
    const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
    let committedReport: string | null = null;
    try {
      committedReport = git("show", "HEAD:tests/eval/reports/matching.json");
    } catch {
      committedReport = null;
    }
    assertFrozen({ hash, committedReport, dirty: git("status", "--porcelain").trim() !== "" });
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("The evaluation may not use the network.");
    }),
  );
  // A set kept elsewhere, such as the holdout, needs --refresh-embeddings: the committed cache
  // holds only the dev set's texts, and the local model fills the rest without saving them.
  const modelDirectory = process.env.EMBEDDING_MODEL_DIR || join(process.cwd(), ".models");
  ({ embedder, finish: finishEmbedding } = await evalEmbedder({
    file: cacheFile,
    model: localModel.id,
    dimensions: localModel.dimensions,
    refresh,
    outsideSet: !dev,
    loadSource: () => loadLocalEmbedder(modelDirectory),
  }));
  store = await loadEvalStore(import.meta.url, set, { embedder });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await store?.drop();
});

const keyOf = (faqId: string) => store.keyOf({ kind: "faq", id: faqId } as SearchResult);

async function matchAll(settings: MatchSettings): Promise<MatchOutcome[]> {
  const outcomes: MatchOutcome[] = [];
  for (const question of set.questions) {
    const found = await match(store.caps[question.asker], question.text, embedder, settings);
    outcomes.push({
      id: question.id,
      type: question.type,
      asker: question.asker,
      text: question.text,
      expect: question.expect,
      state: found.state,
      key: found.faqId === null ? null : keyOf(found.faqId),
      score: found.score === null ? null : Math.round(found.score * 10_000) / 10_000,
      candidates: found.candidates.map((candidate) => keyOf(candidate.faqId)),
      candidateScores: found.candidates.map(
        (candidate) => Math.round(candidate.score * 10_000) / 10_000,
      ),
      loweredBy: found.loweredBy,
    });
  }
  return outcomes;
}

it("matches within the gates' sight, leaks nothing, and writes the report", async () => {
  expect(bands.model).toBe(localModel.id);
  const outcomes = await matchAll({ bands, guards });
  const again = await matchAll({ bands, guards });
  const metrics = matchingMetrics(outcomes, store.mayRead);
  expect(matchingMetrics(again, store.mayRead)).toEqual(metrics);

  const vector = await askAll(set, store, {
    name: "vector",
    model: embedder.model,
    search: (caps, question) => vectorSearch(caps, question, embedder),
  });
  const recallAt5 = metricsFor(vector, 1, store.mayRead).recallAt5;
  const measured = { ...metrics, recallAt5 };
  const gates = Object.fromEntries(
    Object.entries(matchingGates).map(([name, bar]) => {
      const value = measured[name as keyof typeof matchingGates];
      const met = value !== null && ("atLeast" in bar ? value >= bar.atLeast : value <= bar.atMost);
      return [
        name,
        { value, bar: "atLeast" in bar ? `>= ${bar.atLeast}` : `<= ${bar.atMost}`, met },
      ];
    }),
  );

  const report: Record<string, unknown> = {
    ...(dev ? {} : { holdout: true }),
    set: set.name,
    setVersion: set.version,
    model: bands.model,
    commit: currentCommit(),
    settingsHash: hash,
    bands,
    guards,
    metrics: measured,
    gates,
  };

  if (dev) {
    // The bands' rules: possible with the high band empty, high with every guard on.
    const offered = await matchAll({
      bands: { model: bands.model, high: null, possible: 0 },
      guards,
    });
    const open = await matchAll({
      bands: { model: bands.model, high: 0.0001, possible: 0 },
      guards,
    });
    const possible = possibleFor(offered);
    const high = highFor(open, possible);
    console.log(JSON.stringify({ rules: { high, possible } }));
    expect(bands.possible).toBe(possible);
    expect(bands.high).toBe(high);
    // Questions with no answer that still get an offer, and how close the two bars sit: on this
    // model the possible band is mostly matches a guard lowered.
    report.notes = {
      rules: bandRules,
      noAnswerOffered: `${
        outcomes.filter((outcome) => outcome.expect === "none" && outcome.state !== "not_answered")
          .length
      } of ${outcomes.filter((outcome) => outcome.expect === "none").length}`,
      possibleByGuard: `${
        outcomes.filter((outcome) => outcome.state === "possible" && outcome.loweredBy.length > 0)
          .length
      } of ${metrics.possible}`,
      barGap: high === null ? null : Math.round((high - possible) * 10_000) / 10_000,
    };
    report.costs = guardCosts(open);
    report.misses = outcomes
      .filter((outcome) => outcome.state === "answered" && outcome.key !== outcome.expect)
      .map(
        (outcome) =>
          `${outcome.id} ${outcome.asker}: expects ${outcome.expect}; got ${outcome.key} ${outcome.score}`,
      );
  }

  finishEmbedding();
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ set: set.name, metrics: measured }));
  expect(metrics.audienceLeaks).toBe(0);
  expect(metrics.negationPairsAnswered).toBe(0);
});

/**
 * What each guard does on dev at the high bar: how often it fires, how often only it fires, the
 * right answers it lowers, and, per contrast pattern, the right answers that pattern lowers.
 */
function guardCosts(open: readonly MatchOutcome[]) {
  const high = bands.high ?? Infinity;
  const confident = open.filter((outcome) => outcome.score !== null && outcome.score >= high);
  const right = confident.filter((outcome) => outcome.key === outcome.expect);
  return {
    confident: confident.length,
    guards: Object.fromEntries(
      guardNames.map((name) => [
        name,
        {
          fires: confident.filter((outcome) => outcome.loweredBy.includes(name)).length,
          alone: confident.filter(
            (outcome) => outcome.loweredBy.length === 1 && outcome.loweredBy[0] === name,
          ).length,
          rightLowered: right.filter((outcome) => outcome.loweredBy.includes(name)).length,
        },
      ]),
    ),
    marginWithSectionFirst: confident.filter(
      (outcome) =>
        outcome.loweredBy.includes("margin") && outcome.loweredBy.includes("section_first"),
    ).length,
    contrastPatterns: Object.fromEntries(
      guards.contrast.map((pattern) => [
        pattern,
        right.filter((outcome) => contrasts(outcome.text, [pattern])).length,
      ]),
    ),
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
