import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

import {
  cosine,
  countsOf,
  groupsCacheFile,
  replayGroups,
  thresholdFor,
  type GroupedText,
} from "./groups-rules";

const item = (text: string, intended: string, vector: number[]): GroupedText => ({
  text,
  intended,
  vector,
});

describe("replaying the grouping", () => {
  it("joins the same words first, then the nearest at the threshold, else opens a group", () => {
    const items = [
      item("Can I work abroad?", "a", [1, 0, 0]),
      item("Other words entirely", "b", [0, 1, 0]),
      // Nearer the second by meaning, but the same words as the first.
      item("can I work abroad", "a", [0, 1, 0]),
      item("Working from another country", "a", [0.95, 0.31, 0]),
      item("Something unrelated", "c", [0, 0, 1]),
    ];
    expect(replayGroups(items, 0.9)).toEqual([0, 1, 0, 0, 2]);
    expect(replayGroups(items, 0.99)).toEqual([0, 1, 0, 2, 3]);
  });

  it("counts wrong merges among all pairs, and intended groups split apart", () => {
    const items = [item("one", "a", [1, 0]), item("two", "a", [1, 0]), item("three", "b", [1, 0])];
    expect(countsOf(items, [0, 0, 0])).toEqual({
      pairs: 3,
      wrongMerges: 2,
      intendedGroups: 2,
      duplicated: 0,
      groups: 1,
    });
    expect(countsOf(items, [0, 1, 2])).toMatchObject({ wrongMerges: 0, duplicated: 1, groups: 3 });
  });

  it("takes the lowest threshold from which wrong merges stay within the allowance", () => {
    const items = [
      item("alpha", "a", [1, 0]),
      item("alpha again", "a", [0.9, 0.436]),
      item("beta", "b", [0.6, 0.8]),
    ];
    // Below cos(beta, alpha again) = 0.889, beta joins and the merges are wrong.
    expect(thresholdFor(items, 0, [0.5, 0.8, 0.88, 0.89, 0.9, 0.95])).toBe(0.89);
    expect(thresholdFor(items, 1, [0.5, 0.9])).toBe(0.5);
  });

  it("scores vectors by cosine, 0 for an empty one", () => {
    expect(cosine([1, 0], [1, 0])).toBe(1);
    expect(cosine([1, 0], [0, 1])).toBe(0);
    expect(cosine([0, 0], [1, 0])).toBe(0);
  });
});

describe("the grouping vectors", () => {
  it("are cached apart from the matching evaluation's", () => {
    const shared = join("/repo", "tests", "eval", "embeddings", "m.json");
    expect(groupsCacheFile("/repo", "m")).not.toBe(shared);
    expect(groupsCacheFile("/repo", "m")).toBe(
      join("/repo", "tests", "eval", "embeddings", "m.passages.json"),
    );
  });

  it("are never cached in the application: only the evaluation uses the cached embedder", () => {
    const root = process.cwd();
    const files = (directory: string): string[] =>
      readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) return files(path);
        return /\.(ts|tsx)$/.test(entry.name) ? [relative(root, path).split(sep).join("/")] : [];
      });
    const users = files(join(root, "src")).filter((file) =>
      readFileSync(join(root, file), "utf8").includes("createCachedEmbedder"),
    );
    expect(users).toEqual([]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
