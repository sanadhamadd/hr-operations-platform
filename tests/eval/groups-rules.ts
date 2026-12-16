import { join } from "node:path";

import { normalisedQuestion } from "@/lib/matching/grouping";

/*
 * The rules behind the join threshold, as pure functions over the dev set's vectors. Grouping is
 * replayed as the question service groups unanswered questions, in the set's order: the same words
 * join their group; else the question joins the group of the kept question nearest it, when that
 * scores at least the threshold; else it opens a group. No group is resolved here.
 *
 * Two texts belong together when they expect the same FAQ or policy section; a text that expects
 * none belongs only with its own entry's texts.
 */

export type GroupedText = { text: string; intended: string; vector: readonly number[] };

/** The cache of the grouping vectors: a file of its own, so neither evaluation prunes the other's. */
export function groupsCacheFile(root: string, model: string): string {
  return join(root, "tests", "eval", "embeddings", `${model}.passages.json`);
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let left = 0;
  let right = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    left += a[i]! * a[i]!;
    right += b[i]! * b[i]!;
  }
  return left === 0 || right === 0 ? 0 : dot / Math.sqrt(left * right);
}

/** Every pair's score, computed once for every threshold tried. */
export function scoresOf(items: readonly GroupedText[]): number[][] {
  return items.map((item, i) =>
    items.map((other, j) => (j < i ? cosine(item.vector, other.vector) : 0)),
  );
}

/** The group each text ends in, by the service's rule, at `threshold`. */
export function replayGroups(
  items: readonly GroupedText[],
  threshold: number,
  scores: number[][] = scoresOf(items),
): number[] {
  const groupOf: number[] = [];
  const byWords = new Map<string, number>();
  let groups = 0;
  items.forEach((item, i) => {
    const key = normalisedQuestion(item.text);
    const same = byWords.get(key);
    if (same !== undefined) {
      groupOf.push(same);
      return;
    }
    let best = -1;
    let bestScore = -Infinity;
    for (let j = 0; j < i; j++) {
      if (scores[i]![j]! >= threshold && scores[i]![j]! > bestScore) {
        best = j;
        bestScore = scores[i]![j]!;
      }
    }
    if (best >= 0) {
      groupOf.push(groupOf[best]!);
      return;
    }
    groupOf.push(groups);
    byWords.set(key, groups);
    groups += 1;
  });
  return groupOf;
}

export type GroupCounts = {
  pairs: number;
  /** Pairs of texts that belong apart, placed in one group. */
  wrongMerges: number;
  intendedGroups: number;
  /** Intended groups whose texts were split across more than one group. */
  duplicated: number;
  groups: number;
};

export function countsOf(items: readonly GroupedText[], groupOf: readonly number[]): GroupCounts {
  let pairs = 0;
  let wrongMerges = 0;
  for (let i = 0; i < items.length; i++) {
    for (let j = 0; j < i; j++) {
      pairs += 1;
      if (groupOf[i] === groupOf[j] && items[i]!.intended !== items[j]!.intended) wrongMerges += 1;
    }
  }
  const placed = new Map<string, Set<number>>();
  items.forEach((item, i) => {
    const groups = placed.get(item.intended) ?? new Set<number>();
    groups.add(groupOf[i]!);
    placed.set(item.intended, groups);
  });
  return {
    pairs,
    wrongMerges,
    intendedGroups: placed.size,
    duplicated: [...placed.values()].filter((groups) => groups.size > 1).length,
    groups: new Set(groupOf).size,
  };
}

/** The thresholds tried: every 0.0001 from 0.5 to 1. */
export const candidateThresholds = Array.from({ length: 5_001 }, (_, i) =>
  Number((0.5 + i / 10_000).toFixed(4)),
);

/**
 * The lowest threshold from which, at every threshold tried above it too, wrong merges stay within
 * `allowance` of all pairs. Null when even 1 does not meet it.
 */
export function thresholdFor(
  items: readonly GroupedText[],
  allowance: number,
  candidates: readonly number[] = candidateThresholds,
): number | null {
  const scores = scoresOf(items);
  let lowest: number | null = null;
  for (const threshold of [...candidates].sort((a, b) => b - a)) {
    const counts = countsOf(items, replayGroups(items, threshold, scores));
    if (counts.wrongMerges > allowance * counts.pairs) break;
    lowest = threshold;
  }
  return lowest;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
