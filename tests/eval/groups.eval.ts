import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { grouping } from "@/lib/matching/grouping";

import { loadLocalEmbedder, localModel } from "../data/eval-loader";
import { evalEmbedder, type CachedEmbedder } from "./embedding-cache";
import { currentCommit } from "./harness";
import {
  collapseIdentical,
  countsOf,
  curveThresholds,
  groupsCacheFile,
  replayGroups,
  type GroupedText,
} from "./groups-rules";
import { resultPath } from "./matching-rules";
import { devSetDirectory } from "./set";

// The evaluation loader reaches server-only modules; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * What grouping unanswered questions by meaning would do, on the synthetic dev set only: there is
 * no holdout run and no freeze. Every dev text is treated as an unanswered question, in the set's
 * order, embedded as a passage, as the question service embeds them, with vectors read from their
 * own committed cache; texts with the same words are collapsed first. The run writes the curve of
 * groups, wrong pairs among those grouped together, and intended groups split, from exact words
 * only through thresholds 0.7 to 0.9, to tests/eval/reports/groups.json, for the owner to decide
 * whether to turn grouping by meaning on. With EVAL_REFRESH_EMBEDDINGS=1 the fetched local model
 * fills the cache. Only aggregate counts are reported.
 */

if (process.env.EVAL_HOLDOUT === "1" || process.env.EVAL_SET_DIR) {
  throw new Error("Grouping is measured on the dev set only; there is no holdout run.");
}

/** The owner's bar for intended groups split apart, reported, not enforced. */
const duplicateGate = 0.05;
// EVAL_OUT may move the report, but never to anywhere else in the repository.
const report = resultPath({
  dev: true,
  requested: process.env.EVAL_OUT || undefined,
  devReport: join(process.cwd(), "tests", "eval", "reports", "groups.json"),
  repository: process.cwd(),
});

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
  // Saved before any check, so a refreshed cache is kept whatever the run finds.
  finishEmbedding();
  const all: GroupedText[] = texts.map((text, i) => ({ ...text, vector: vectors[i]! }));
  // The same words are one question to the service, whoever asks.
  const { kept: items, copies, copiesApart } = collapseIdentical(all);

  expect(grouping.model).toBe(localModel.id);
  const rate = (n: number, of: number) => (of === 0 ? 0 : Math.round((n / of) * 10_000) / 10_000);
  const row = (threshold: number | null) => {
    const at = countsOf(items, replayGroups(items, threshold));
    return {
      threshold: threshold ?? "exact words only",
      groups: at.groups,
      wrongOfTogether: `${at.wrongMerges} of ${at.together} (${rate(at.wrongMerges, at.together)})`,
      split: `${at.duplicated} of ${at.intendedGroups} (${rate(at.duplicated, at.intendedGroups)})`,
    };
  };
  const curve = [row(null), ...curveThresholds.map(row)];
  console.log(JSON.stringify({ curve }));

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
        joinThreshold: grouping.joinThreshold,
        texts: all.length,
        identicalCopies: {
          collapsed: copies,
          belongingApart: copiesApart,
          note: "same words, different intended group: no threshold can part them",
        },
        measured: items.length,
        duplicateGate: `split <= ${duplicateGate}`,
        curve,
      },
      null,
      2,
    )}\n`,
  );
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
