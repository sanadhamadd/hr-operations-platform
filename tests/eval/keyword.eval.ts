import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { keywordSearch } from "@/lib/data/access/retrieval";

import { loadEvalStore, type EvalStore } from "../data/eval-loader";
import { askAll, reportFor, type Retriever } from "./harness";
import { resultPath } from "./matching-rules";
import { readEvalSet } from "./set";
import { thresholdFor, thresholds } from "./thresholds";

// The access modules are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * The keyword retriever over an evaluation set: the dev set unless EVAL_SET_DIR names another.
 * A run on any set but dev, with or without EVAL_HOLDOUT=1, prints or writes only the metrics,
 * never a question or a result. The report goes to EVAL_OUT, a file outside the repository, or
 * for the dev set without it to tests/eval/reports/keyword.json.
 */

const holdout = process.env.EVAL_HOLDOUT === "1";
const setDirectory = process.env.EVAL_SET_DIR || undefined;
const set = readEvalSet(setDirectory);
const dev = !holdout && !setDirectory;
const retriever: Retriever = { name: "keyword", model: null, search: keywordSearch };
const requested = process.env.EVAL_OUT || undefined;
// Without EVAL_OUT a run on another set only prints its metrics.
const out =
  dev || requested
    ? resultPath({
        dev,
        requested,
        devReport: join(process.cwd(), "tests", "eval", "reports", "keyword.json"),
        repository: process.cwd(),
      })
    : undefined;

let store: EvalStore;

beforeAll(async () => {
  store = await loadEvalStore(import.meta.url, set);
});

afterAll(async () => {
  await store?.drop();
});

it("gives the same numbers twice, leaks nothing, and writes the report", async () => {
  const outcomes = await askAll(set, store, retriever);
  const first = reportFor(set, store, retriever, thresholds.keyword, outcomes, { holdout: !dev });
  const second = reportFor(
    set,
    store,
    retriever,
    thresholds.keyword,
    await askAll(set, store, retriever),
    { holdout: !dev },
  );

  expect(second.metrics).toEqual(first.metrics);
  expect(second.byType).toEqual(first.byType);
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(first, null, 2)}\n`);
  }
  console.log(
    JSON.stringify({
      set: first.set,
      retriever: first.retriever,
      metrics: first.metrics,
      ...(dev ? { ruleThreshold: thresholdFor(outcomes) } : {}),
    }),
  );
  expect(first.metrics.audienceLeaks).toBe(0);
  // The recorded threshold still follows the rule on the dev set.
  if (dev) expect(thresholds.keyword.high).toBe(thresholdFor(outcomes));
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
