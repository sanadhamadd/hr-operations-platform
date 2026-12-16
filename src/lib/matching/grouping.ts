/*
 * The score at which an unanswered question joins an open group by meaning, for the embedding
 * model named. Chosen on the synthetic dev set only, by a fixed rule that every dev run checks
 * again (tests/eval/groups.eval.ts): the lowest score at which questions of different intended
 * groups merged stay within `wrongMergeAllowance` of all pairs placed together. There is no
 * holdout and no freeze: the data are synthetic, and a wrong join costs HR a glance, not an
 * employee an answer.
 */

export type Grouping = {
  /** The embedding model the score is a similarity of. */
  model: string;
  /** The lowest cosine score at which a question joins a group by meaning. */
  joinThreshold: number;
};

/** The constant of the threshold's rule. */
export const groupingRules = { wrongMergeAllowance: 0.01 } as const;

export const grouping: Grouping = {
  model: "bge-small-en-v1.5-q8@ea104dacec62",
  joinThreshold: 0.7887,
};

/** `value`, refused unless the threshold is a score above 0 and at most 1. */
export function checkedGrouping(value: Grouping): Grouping {
  if (!(value.joinThreshold > 0 && value.joinThreshold <= 1)) {
    throw new Error("The join threshold must be a score above 0 and at most 1.");
  }
  if (typeof value.model !== "string" || value.model.length === 0) {
    throw new Error("The join threshold names its embedding model.");
  }
  return value;
}

/**
 * The words two questions must share to be grouped by them alone: NFKC, lower case, straight
 * quotes, single spaces and no closing punctuation, so "Leave?" and "leave" are one question.
 */
export function normalisedQuestion(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”‟″]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[?.!\s]+$/, "");
}

/** Refuses an embedder whose model is not the one the threshold was chosen for. */
export function assertGroupingModel(value: Grouping, embedderModel: string): void {
  if (value.model !== embedderModel) {
    throw new Error(
      `The join threshold is for ${value.model}, not for vectors of ${embedderModel}.`,
    );
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
