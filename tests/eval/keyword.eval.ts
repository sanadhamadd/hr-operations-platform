import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { keywordSearch } from "@/lib/data/access/retrieval";

import { loadEvalStore, type EvalStore } from "../data/eval-loader";
import { askAll, reportFor, type Retriever } from "./harness";
import { readEvalSet } from "./set";
import { thresholds } from "./thresholds";

// The access modules are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * The keyword retriever over an evaluation set: the dev set unless EVAL_SET_DIR names another.
 * With EVAL_HOLDOUT=1 only the metrics are printed or written, never a question or a result.
 * The report goes to EVAL_OUT, or for the dev set to tests/eval/reports/keyword.json.
 */

const holdout = process.env.EVAL_HOLDOUT === "1";
const set = readEvalSet(process.env.EVAL_SET_DIR || undefined);
const retriever: Retriever = { name: "keyword", model: null, search: keywordSearch };
const out =
  process.env.EVAL_OUT ||
  (holdout ? undefined : join(process.cwd(), "tests", "eval", "reports", "keyword.json"));

let store: EvalStore;

beforeAll(async () => {
  store = await loadEvalStore(import.meta.url, set);
});

afterAll(async () => {
  await store?.drop();
});

it("gives the same numbers twice, leaks nothing, and writes the report", async () => {
  const first = reportFor(
    set,
    store,
    retriever,
    thresholds.keyword,
    await askAll(set, store, retriever),
    {
      holdout,
    },
  );
  const second = reportFor(
    set,
    store,
    retriever,
    thresholds.keyword,
    await askAll(set, store, retriever),
    {
      holdout,
    },
  );

  expect(second.metrics).toEqual(first.metrics);
  expect(second.byType).toEqual(first.byType);
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(first, null, 2)}\n`);
  }
  console.log(
    JSON.stringify({ set: first.set, retriever: first.retriever, metrics: first.metrics }),
  );
  expect(first.metrics.audienceLeaks).toBe(0);
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
