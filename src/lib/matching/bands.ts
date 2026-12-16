/*
 * The scores that place an FAQ match in a band, for the embedding model named. Chosen on the dev
 * evaluation set only, each by a fixed rule that every dev run checks again, and frozen before the
 * holdout set is run; the evaluation records a hash of the values and of the rules' constants.
 * - possible: the lowest score at which at least `possibleRecall` of the questions whose answer is
 *   an FAQ still have it offered. A possible match is a suggestion the asker confirms, so missing
 *   an answerable question costs more than offering one: on dev, 28 of 69 questions with no answer
 *   get an offer.
 * - high: the lowest score strictly above possible at which answered wrong FAQs stay within
 *   `wrongFaqAllowance` of the questions, with every guard on. null leaves the high band empty:
 *   nothing is answered without the asker confirming it.
 * On this model the two sit almost together, so scores alone place few questions in the possible
 * band: a possible match is nearly always a confident one that a guard lowered.
 */

export type Bands = {
  /** The embedding model the scores are similarities of. */
  model: string;
  high: number | null;
  possible: number;
};

/** The constants of the bands' rules, frozen with the bands. */
export const bandRules = { possibleRecall: 0.9, wrongFaqAllowance: 0.01 } as const;

export const bands: Bands = {
  model: "bge-small-en-v1.5-q8@ea104dacec62",
  high: 0.8385,
  possible: 0.8371,
};

/** `value`, refused unless possible is a score from 0 to 1 below high. */
export function checkedBands(value: Bands): Bands {
  if (!(value.possible >= 0 && value.possible <= 1)) {
    throw new Error("The possible band must start at a score from 0 to 1.");
  }
  if (value.high !== null && !(value.high > value.possible && value.high <= 1)) {
    throw new Error("The high band must start above the possible band, at a score up to 1.");
  }
  return value;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
