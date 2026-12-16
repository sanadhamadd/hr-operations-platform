import { join } from "node:path";

import { normalisedQuestion } from "@/lib/matching/grouping";

/*
 * The rules behind the join threshold, as pure functions over the dev set's vectors. Grouping is
 * replayed as the question service groups unanswered questions, in the set's order: the same words
 * join their group; else the question joins the group of the kept question nearest it, when that
 * scores at least the threshold; else it opens a group. No group is resolved here.
 *
 * Two texts belong together when they expect the same FAQ or policy section; a text that expects
 * none belongs only with its own entry's texts. Texts with the same words are one question to the
 * service, whoever asks, so they are collapsed into one before measuring; those whose copies
 * belong apart are counted on their own, since no threshold can part them.
 *
 * Wrong merges are counted among the pairs placed together, which is what HR sees in a group.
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

/**
 * Texts with the same words as an earlier one dropped, and how many dropped copies belonged in
 * another intended group than the text kept.
 */
export function collapseIdentical(items: readonly GroupedText[]): {
  kept: GroupedText[];
  copies: number;
  copiesApart: number;
} {
  const first = new Map<string, GroupedText>();
  let copies = 0;
  let copiesApart = 0;
  for (const item of items) {
    const key = normalisedQuestion(item.text);
    const earlier = first.get(key);
    if (!earlier) {
      first.set(key, item);
      continue;
    }
    copies += 1;
    if (earlier.intended !== item.intended) copiesApart += 1;
  }
  return { kept: [...first.values()], copies, copiesApart };
}

/** The group each text ends in, by the service's rule, at `threshold`; null for words only. */
export function replayGroups(
  items: readonly GroupedText[],
  threshold: number | null,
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
      if (threshold !== null && scores[i]![j]! >= threshold && scores[i]![j]! > bestScore) {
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
  /** Pairs of texts placed in one group. */
  together: number;
  /** Of those, the pairs that belong apart. */
  wrongMerges: number;
  intendedGroups: number;
  /** Intended groups whose texts were split across more than one group. */
  duplicated: number;
  groups: number;
};

export function countsOf(items: readonly GroupedText[], groupOf: readonly number[]): GroupCounts {
  let together = 0;
  let wrongMerges = 0;
  for (let i = 0; i < items.length; i++) {
    for (let j = 0; j < i; j++) {
      if (groupOf[i] !== groupOf[j]) continue;
      together += 1;
      if (items[i]!.intended !== items[j]!.intended) wrongMerges += 1;
    }
  }
  const placed = new Map<string, Set<number>>();
  items.forEach((item, i) => {
    const groups = placed.get(item.intended) ?? new Set<number>();
    groups.add(groupOf[i]!);
    placed.set(item.intended, groups);
  });
  return {
    together,
    wrongMerges,
    intendedGroups: placed.size,
    duplicated: [...placed.values()].filter((groups) => groups.size > 1).length,
    groups: new Set(groupOf).size,
  };
}

/** The thresholds the curve shows: every 0.02 from 0.7 to 0.9. */
export const curveThresholds = Array.from({ length: 11 }, (_, i) =>
  Number((0.7 + i * 0.02).toFixed(2)),
);

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
