import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { Embedder } from "../data/eval-loader";
import { cacheKey, createCachedEmbedder, evalEmbedder } from "./embedding-cache";
import { gateResults } from "./gates";
import type { Metrics } from "./metrics";

/* The committed embeddings cache, and the gates every report states. */

const directories: string[] = [];
const cacheFile = () => {
  const directory = mkdtempSync(join(tmpdir(), "eval-cache-"));
  directories.push(directory);
  return join(directory, "cache.json");
};
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const source = (): Embedder & { calls: string[] } => {
  const calls: string[] = [];
  const vectorOf = (text: string) => [text.length, 0.5, -1];
  return {
    calls,
    model: "m",
    dimensions: 3,
    embedPassages: async (texts) => (calls.push(...texts), texts.map(vectorOf)),
    embedQuery: async (text) => (calls.push(`?${text}`), vectorOf(text)),
  };
};

describe("the embeddings cache", () => {
  it("fills from the source on a refresh, and is read back without it", async () => {
    const file = cacheFile();
    const filling = createCachedEmbedder({ file, model: "m", dimensions: 3, source: source() });
    expect(await filling.embedPassages(["one", "three"])).toEqual([
      [3, 0.5, -1],
      [5, 0.5, -1],
    ]);
    expect(await filling.embedQuery("one")).toEqual([3, 0.5, -1]);
    filling.save();

    const cached = createCachedEmbedder({ file, model: "m", dimensions: 3 });
    expect(await cached.embedPassages(["three", "one"])).toEqual([
      [5, 0.5, -1],
      [3, 0.5, -1],
    ]);
    expect(await cached.embedQuery("one")).toEqual([3, 0.5, -1]);
  });

  it("keeps passages and questions apart, and keys by model", () => {
    expect(cacheKey("m", "passage", "one")).not.toBe(cacheKey("m", "query", "one"));
    expect(cacheKey("m", "passage", "one")).not.toBe(cacheKey("n", "passage", "one"));
  });

  it("stops the run on a text it lacks, naming the fix", async () => {
    const file = cacheFile();
    writeFileSync(file, JSON.stringify({ model: "m", dimensions: 3, vectors: {} }));
    const cached = createCachedEmbedder({ file, model: "m", dimensions: 3 });
    await expect(cached.embedQuery("missing")).rejects.toThrow(/--refresh-embeddings/);
    // The message names the text by a key prefix, never by its words.
    await expect(cached.embedQuery("a holdout question's words")).rejects.toThrow(
      new RegExp(`key ${cacheKey("m", "query", "a holdout question's words").slice(0, 8)}\\.`),
    );
    await expect(cached.embedQuery("a holdout question's words")).rejects.not.toThrow(/holdout/);
  });

  it("refuses a cache of another model, or a vector of the wrong length", async () => {
    const file = cacheFile();
    writeFileSync(file, JSON.stringify({ model: "other", dimensions: 3, vectors: {} }));
    expect(() => createCachedEmbedder({ file, model: "m", dimensions: 3 })).toThrow(/other/);
    writeFileSync(
      file,
      JSON.stringify({
        model: "m",
        dimensions: 3,
        vectors: { [cacheKey("m", "query", "x")]: Buffer.from([1, 2]).toString("hex") },
      }),
    );
    await expect(
      createCachedEmbedder({ file, model: "m", dimensions: 3 }).embedQuery("x"),
    ).rejects.toThrow(/wrong length/);
  });

  it("asks the source only for what it lacks, and saves only what the run used", async () => {
    const file = cacheFile();
    const first = createCachedEmbedder({ file, model: "m", dimensions: 3, source: source() });
    await first.embedPassages(["old", "kept"]);
    first.save();
    const refill = source();
    const second = createCachedEmbedder({ file, model: "m", dimensions: 3, source: refill });
    await second.embedPassages(["kept", "new"]);
    second.save();
    expect(refill.calls).toEqual(["new"]);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { vectors: Record<string, string> };
    expect(Object.keys(saved.vectors).sort()).toEqual(
      [cacheKey("m", "passage", "kept"), cacheKey("m", "passage", "new")].sort(),
    );
  });

  it("is never written without a refresh", () => {
    const file = cacheFile();
    expect(() => createCachedEmbedder({ file, model: "m", dimensions: 3 }).save()).toThrow();
  });

  it("refuses a refreshing embedder of another model", () => {
    expect(() =>
      createCachedEmbedder({ file: cacheFile(), model: "x", dimensions: 3, source: source() }),
    ).toThrow(/not the cache's model/);
  });
});

describe("the gates", () => {
  const metrics = (change: Partial<Metrics>): Metrics => ({
    questions: 10,
    recallAt5: 0.95,
    highBandPrecision: 0.96,
    highBand: 5,
    wrongFaqRate: 0.01,
    duplicateRate: 0,
    audienceLeaks: 0,
    noneHeld: 1,
    ...change,
  });

  it("are all met by a run that clears every bar", () => {
    expect(Object.values(gateResults(metrics({}))).every((gate) => gate.met)).toBe(true);
  });

  it("say which bar a run misses, and treat a missing value as a miss", () => {
    const results = gateResults(metrics({ recallAt5: 0.89, highBandPrecision: null }));
    expect(results.recallAt5).toEqual({ value: 0.89, bar: ">= 0.9", met: false });
    expect(results.highBandPrecision.met).toBe(false);
    expect(gateResults(metrics({ audienceLeaks: 1 })).audienceLeaks).toEqual({
      value: 1,
      bar: "<= 0",
      met: false,
    });
  });
});

describe("an evaluation run's embedder", () => {
  const empty = () => {
    const file = cacheFile();
    writeFileSync(file, JSON.stringify({ model: "m", dimensions: 3, vectors: {} }));
    return file;
  };

  it("embeds a set kept elsewhere with the local model, and never saves its texts", async () => {
    const file = empty();
    const before = readFileSync(file, "utf8");
    const run = await evalEmbedder({
      file,
      model: "m",
      dimensions: 3,
      refresh: true,
      outsideSet: true,
      loadSource: async () => source(),
    });
    expect(await run.embedder.embedQuery("a holdout question")).toHaveLength(3);
    run.finish();
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("writes the dev set's cache back after a refresh", async () => {
    const file = empty();
    const run = await evalEmbedder({
      file,
      model: "m",
      dimensions: 3,
      refresh: true,
      outsideSet: false,
      loadSource: async () => source(),
    });
    await run.embedder.embedQuery("a dev question");
    run.finish();
    const saved = JSON.parse(readFileSync(file, "utf8")) as { vectors: Record<string, string> };
    expect(Object.keys(saved.vectors)).toEqual([cacheKey("m", "query", "a dev question")]);
  });

  it("loads no model without a refresh, and stops on a text the cache lacks", async () => {
    let loaded = false;
    const run = await evalEmbedder({
      file: empty(),
      model: "m",
      dimensions: 3,
      refresh: false,
      outsideSet: true,
      loadSource: async () => {
        loaded = true;
        return source();
      },
    });
    await expect(run.embedder.embedQuery("missing")).rejects.toThrow(/--refresh-embeddings/);
    expect(loaded).toBe(false);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
