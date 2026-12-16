/*
 * Whether unanswered questions are also grouped by meaning, and at what score, for the embedding
 * model named. Off by default (joinThreshold null): questions are grouped by their exact words
 * only. On the synthetic dev set, no threshold groups paraphrases together without grouping many
 * more questions wrongly than rightly (tests/eval/reports/groups.json and docs/decisions/0002), so
 * turning it on, and at which score, is the owner's decision from that curve.
 */

export type Grouping = {
  /** The embedding model the score is a similarity of. */
  model: string;
  /**
   * The lowest cosine score at which a question joins a group by meaning, or null for grouping by
   * the exact words only, when no vector is made or stored.
   */
  joinThreshold: number | null;
};

export const grouping: Grouping = {
  model: "bge-small-en-v1.5-q8@ea104dacec62",
  joinThreshold: null,
};

/** `value`, refused unless the threshold is null or a score above 0 and at most 1. */
export function checkedGrouping(value: Grouping): Grouping {
  if (value.joinThreshold !== null && !(value.joinThreshold > 0 && value.joinThreshold <= 1)) {
    throw new Error("The join threshold must be null or a score above 0 and at most 1.");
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
