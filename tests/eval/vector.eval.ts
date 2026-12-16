import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { vectorSearch } from "@/lib/data/access/retrieval";

import { loadEvalStore, loadLocalEmbedder, localModel, type EvalStore } from "../data/eval-loader";
import { createCachedEmbedder, type CachedEmbedder } from "./embedding-cache";
import { askAll, reportFor, type Retriever } from "./harness";
import { resultPath } from "./matching-rules";
import { readEvalSet } from "./set";
import { thresholdFor, thresholds } from "./thresholds";

// The access modules are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * The vector retriever over an evaluation set, with the local model's vectors read from the
 * committed cache, so the run needs neither the model nor the network: any fetch fails the run.
 * With EVAL_REFRESH_EMBEDDINGS=1 the fetched model fills and rewrites the cache instead. The set,
 * holdout and output settings are the keyword run's.
 */

const holdout = process.env.EVAL_HOLDOUT === "1";
const refresh = process.env.EVAL_REFRESH_EMBEDDINGS === "1";
const setDirectory = process.env.EVAL_SET_DIR || undefined;
const set = readEvalSet(setDirectory);
const dev = !holdout && !setDirectory;
const cacheFile =
  process.env.EVAL_EMBEDDINGS ||
  join(process.cwd(), "tests", "eval", "embeddings", `${localModel.id}.json`);
const requested = process.env.EVAL_OUT || undefined;
// Without EVAL_OUT a run on another set only prints its metrics.
const out =
  dev || requested
    ? resultPath({
        dev,
        requested,
        devReport: join(process.cwd(), "tests", "eval", "reports", "vector.json"),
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
  const modelDirectory = process.env.EMBEDDING_MODEL_DIR || join(process.cwd(), ".models");
  embedder = createCachedEmbedder({
    file: cacheFile,
    model: localModel.id,
    dimensions: localModel.dimensions,
    source: refresh ? await loadLocalEmbedder(modelDirectory) : undefined,
  });
  retriever = {
    name: "vector",
    model: embedder.model,
    search: (caps, question) => vectorSearch(caps, question, embedder),
  };
  store = await loadEvalStore(import.meta.url, set, { embedder });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await store?.drop();
});

it("gives the same numbers twice, leaks nothing, and writes the report", async () => {
  const outcomes = await askAll(set, store, retriever);
  const first = reportFor(set, store, retriever, thresholds.vector, outcomes, { holdout: !dev });
  const second = reportFor(
    set,
    store,
    retriever,
    thresholds.vector,
    await askAll(set, store, retriever),
    { holdout: !dev },
  );

  expect(second.metrics).toEqual(first.metrics);
  expect(second.byType).toEqual(first.byType);
  // A refresh of the dev set's cache keeps exactly the texts this run embedded.
  if (refresh && !setDirectory) embedder.save();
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
  if (dev) expect(thresholds.vector.high).toBe(thresholdFor(outcomes));
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
