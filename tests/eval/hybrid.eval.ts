import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { hybridSearch, keywordSearch, vectorSearch } from "@/lib/data/access/retrieval";

import { loadEvalStore, localModel, type EvalStore } from "../data/eval-loader";
import { createCachedEmbedder, type CachedEmbedder } from "./embedding-cache";
import { guardRows } from "./guards";
import { askAll, currentCommit, reportFor, type Retriever } from "./harness";
import { resultPath } from "./matching-rules";
import { readEvalSet } from "./set";
import { thresholdFor, thresholds } from "./thresholds";

// The access modules are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * The hybrid retriever over an evaluation set, with the local model's vectors read from the
 * committed cache, so the run needs neither the model nor the network: any fetch fails the run.
 * The set, holdout and output settings are the keyword run's. A dev run also writes
 * tests/eval/reports/guards.json: what each guard would do to the vector retriever's confident
 * answers, for the comparison's appendix.
 */

const holdout = process.env.EVAL_HOLDOUT === "1";
const setDirectory = process.env.EVAL_SET_DIR || undefined;
const set = readEvalSet(setDirectory);
const dev = !holdout && !setDirectory;
const cacheFile =
  process.env.EVAL_EMBEDDINGS ||
  join(process.cwd(), "tests", "eval", "embeddings", `${localModel.id}.json`);
const reports = join(process.cwd(), "tests", "eval", "reports");
const requested = process.env.EVAL_OUT || undefined;
const out =
  dev || requested
    ? resultPath({
        dev,
        requested,
        devReport: join(reports, "hybrid.json"),
        repository: process.cwd(),
      })
    : undefined;

let store: EvalStore;
let embedder: CachedEmbedder;
let retriever: Retriever;

beforeAll(async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("The evaluation may not use the network.");
    }),
  );
  embedder = createCachedEmbedder({
    file: cacheFile,
    model: localModel.id,
    dimensions: localModel.dimensions,
  });
  retriever = {
    name: "hybrid",
    model: embedder.model,
    search: (caps, question) => hybridSearch(caps, question, embedder),
  };
  store = await loadEvalStore(import.meta.url, set, { embedder });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await store?.drop();
});

it("gives the same numbers twice, leaks nothing, and writes the report", async () => {
  const outcomes = await askAll(set, store, retriever);
  const first = reportFor(set, store, retriever, thresholds.hybrid, outcomes, { holdout: !dev });
  const second = reportFor(
    set,
    store,
    retriever,
    thresholds.hybrid,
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
  if (dev) expect(thresholds.hybrid.high).toBe(thresholdFor(outcomes));
});

it("measures the guards on the vector retriever's dev answers", async () => {
  if (!dev) return;
  const ask = (name: string, search: Retriever["search"]) =>
    askAll(set, store, { name, model: null, search });
  const vector = await ask("vector", (caps, question) => vectorSearch(caps, question, embedder));
  const keyword = await ask("keyword", keywordSearch);
  const guards = {
    set: set.name,
    setVersion: set.version,
    retriever: "vector",
    threshold: thresholds.vector.high,
    commit: currentCommit(),
    rows: guardRows(vector, thresholds.vector.high, { name: "keyword", outcomes: keyword }),
  };
  writeFileSync(join(reports, "guards.json"), `${JSON.stringify(guards, null, 2)}\n`);
  expect(guards.rows[0]!.answered).toBeGreaterThan(0);
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
