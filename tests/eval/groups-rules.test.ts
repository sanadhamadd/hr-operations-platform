import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

import {
  collapseIdentical,
  cosine,
  countsOf,
  curveThresholds,
  groupsCacheFile,
  replayGroups,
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

  it("counts wrong merges among the pairs placed together, and intended groups split apart", () => {
    const items = [item("one", "a", [1, 0]), item("two", "a", [1, 0]), item("three", "b", [1, 0])];
    expect(countsOf(items, [0, 0, 0])).toEqual({
      together: 3,
      wrongMerges: 2,
      intendedGroups: 2,
      duplicated: 0,
      groups: 1,
    });
    expect(countsOf(items, [0, 1, 2])).toMatchObject({
      together: 0,
      wrongMerges: 0,
      duplicated: 1,
      groups: 3,
    });
  });

  it("groups by the words alone with no threshold", () => {
    const items = [
      item("Leave?", "a", [1, 0]),
      item("leave", "a", [1, 0]),
      item("Holiday", "a", [1, 0]),
    ];
    expect(replayGroups(items, null)).toEqual([0, 0, 1]);
  });

  it("collapses the same words into one text, counting copies that belong apart", () => {
    const items = [
      item("How much leave?", "faq:leave", [1, 0]),
      item("how much leave", "faq:leave-managers", [1, 0]),
      item("How much leave", "faq:leave", [1, 0]),
      item("Pay day", "faq:pay", [0, 1]),
    ];
    const { kept, copies, copiesApart } = collapseIdentical(items);
    expect(kept.map((kept) => kept.text)).toEqual(["How much leave?", "Pay day"]);
    expect({ copies, copiesApart }).toEqual({ copies: 2, copiesApart: 1 });
  });

  it("draws the curve every 0.02 from 0.7 to 0.9", () => {
    expect(curveThresholds).toEqual([
      0.7, 0.72, 0.74, 0.76, 0.78, 0.8, 0.82, 0.84, 0.86, 0.88, 0.9,
    ]);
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
