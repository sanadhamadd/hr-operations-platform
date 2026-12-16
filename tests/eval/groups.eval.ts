import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { grouping, groupingRules } from "@/lib/matching/grouping";

import { loadLocalEmbedder, localModel } from "../data/eval-loader";
import { evalEmbedder, type CachedEmbedder } from "./embedding-cache";
import { currentCommit } from "./harness";
import {
  countsOf,
  groupsCacheFile,
  replayGroups,
  thresholdFor,
  type GroupedText,
} from "./groups-rules";
import { devSetDirectory } from "./set";

// The evaluation loader reaches server-only modules; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * The join threshold for grouping unanswered questions by meaning, on the synthetic dev set only:
 * there is no holdout run and no freeze. Every dev text is treated as an unanswered question, in
 * the set's order, embedded as a passage, as the question service embeds them, with vectors read
 * from their own committed cache. The run checks that the committed threshold still follows its
 * rule (groupingRules) and writes tests/eval/reports/groups.json. With EVAL_REFRESH_EMBEDDINGS=1
 * the fetched local model fills the cache. Only aggregate counts are reported.
 */

if (process.env.EVAL_HOLDOUT === "1" || process.env.EVAL_SET_DIR) {
  throw new Error("The join threshold is chosen on the dev set only; there is no holdout run.");
}

/** The owner's bar for intended groups split apart, reported, not enforced. */
const duplicateGate = 0.05;
/** Thresholds reported beside the rule's, to show what lowering it trades. */
const tradeOffThresholds = [0.7, 0.725, 0.75, 0.775];
const report = join(process.cwd(), "tests", "eval", "reports", "groups.json");

let embedder: CachedEmbedder;
let finishEmbedding: () => void;

beforeAll(async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("The evaluation may not use the network.");
    }),
  );
  const modelDirectory = process.env.EMBEDDING_MODEL_DIR || join(process.cwd(), ".models");
  ({ embedder, finish: finishEmbedding } = await evalEmbedder({
    file: groupsCacheFile(process.cwd(), localModel.id),
    model: localModel.id,
    dimensions: localModel.dimensions,
    refresh: process.env.EVAL_REFRESH_EMBEDDINGS === "1",
    outsideSet: false,
    loadSource: () => loadLocalEmbedder(modelDirectory),
  }));
});

afterAll(() => {
  vi.unstubAllGlobals();
});

it("groups the dev texts by the committed threshold's rule, and writes the report", async () => {
  const raw = JSON.parse(readFileSync(join(devSetDirectory, "questions.json"), "utf8")) as {
    name: string;
    entries: { expect: string; texts: string[] }[];
  };
  // Texts expecting no answer belong only with their own entry's texts.
  const texts = raw.entries.flatMap((entry, index) =>
    entry.texts.map((text) => ({
      text,
      intended: entry.expect === "none" ? `entry:${index}` : entry.expect,
    })),
  );
  const vectors = await embedder.embedPassages(texts.map(({ text }) => text));
  // Saved before any check, so a refreshed cache is kept even when the threshold must change.
  finishEmbedding();
  const items: GroupedText[] = texts.map((text, i) => ({ ...text, vector: vectors[i]! }));

  const threshold = thresholdFor(items, groupingRules.wrongMergeAllowance);
  console.log(JSON.stringify({ rules: { joinThreshold: threshold } }));
  expect(grouping.model).toBe(localModel.id);
  expect(grouping.joinThreshold).toBe(threshold);

  const counts = countsOf(items, replayGroups(items, grouping.joinThreshold));
  const rate = (n: number, of: number) => Math.round((n / of) * 10_000) / 10_000;
  const tradeOff = [...tradeOffThresholds, grouping.joinThreshold].map((threshold) => {
    const at = countsOf(items, replayGroups(items, threshold));
    return {
      threshold,
      groups: at.groups,
      wrongMerges: `${at.wrongMerges} of ${at.pairs} (${rate(at.wrongMerges, at.pairs)})`,
      split: `${at.duplicated} of ${at.intendedGroups} (${rate(at.duplicated, at.intendedGroups)})`,
    };
  });
  mkdirSync(dirname(report), { recursive: true });
  writeFileSync(
    report,
    `${JSON.stringify(
      {
        set: raw.name,
        model: grouping.model,
        commit: currentCommit(),
        data: "synthetic dev set only; no holdout, no freeze",
        method:
          "a replay of the question service's grouping rule over cached passage vectors, " +
          "not a run of the service",
        rules: groupingRules,
        joinThreshold: grouping.joinThreshold,
        texts: items.length,
        groups: counts.groups,
        wrongMerges: {
          rate: rate(counts.wrongMerges, counts.pairs),
          pairs: `${counts.wrongMerges} of ${counts.pairs}`,
        },
        duplicates: {
          rate: rate(counts.duplicated, counts.intendedGroups),
          intendedGroups: `${counts.duplicated} of ${counts.intendedGroups}`,
          gate: `<= ${duplicateGate}`,
          met: counts.duplicated / counts.intendedGroups <= duplicateGate,
        },
        tradeOff,
      },
      null,
      2,
    )}\n`,
  );
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
