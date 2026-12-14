import type { Asker, Expected, QuestionType } from "./set";

/*
 * The evaluation metrics, computed from each question's label and its ranked results. They never
 * rely on the retriever's own audience filter: a leak is counted from the corpus audiences.
 */

/** One result as the harness records it: the corpus key it names, and its score. */
export type RankedResult = { key: string; score: number };

export type Outcome = {
  id: string;
  text: string;
  asker: Asker;
  type: QuestionType;
  expect: Expected;
  results: RankedResult[];
};

export type Metrics = {
  questions: number;
  /** Questions with a target whose target is in the top 5. */
  recallAt5: number | null;
  /** Of top results at or above the high threshold, the share that are the target. */
  highBandPrecision: number | null;
  /** How many questions had a top result in the high band. */
  highBand: number;
  /** Questions whose high-band top result is an FAQ other than the one expected. */
  wrongFaqRate: number;
  /** Result lists that name the same FAQ or section more than once. */
  duplicateRate: number;
  /** Results, at any rank, the asker may not read. Must be 0. */
  audienceLeaks: number;
  /** Questions expecting nothing that got no high-band result. */
  noneHeld: number | null;
};

export const recallDepth = 5;

const ratio = (part: number, whole: number) =>
  whole === 0 ? null : Math.round((part / whole) * 10_000) / 10_000;

/**
 * The metrics for `outcomes`. `high` is the score a top result needs to count as a confident
 * answer; `mayRead` says whether an asker may read the source a key names.
 */
export function metricsFor(
  outcomes: readonly Outcome[],
  high: number,
  mayRead: (asker: Asker, key: string) => boolean,
): Metrics {
  let withTarget = 0;
  let found = 0;
  let highBand = 0;
  let highRight = 0;
  let wrongFaq = 0;
  let duplicates = 0;
  let leaks = 0;
  let none = 0;
  let noneHeld = 0;

  for (const outcome of outcomes) {
    const keys = outcome.results.map((result) => result.key);
    const top = outcome.results[0];
    const confident = top !== undefined && top.score >= high;

    if (outcome.expect === "none") {
      none++;
      if (!confident) noneHeld++;
    } else {
      withTarget++;
      if (keys.slice(0, recallDepth).includes(outcome.expect)) found++;
    }
    if (confident) {
      highBand++;
      if (top.key === outcome.expect) highRight++;
      else if (top.key.startsWith("faq:")) wrongFaq++;
    }
    if (new Set(keys).size !== keys.length) duplicates++;
    leaks += keys.filter((key) => !mayRead(outcome.asker, key)).length;
  }

  return {
    questions: outcomes.length,
    recallAt5: ratio(found, withTarget),
    highBandPrecision: ratio(highRight, highBand),
    highBand,
    wrongFaqRate: ratio(wrongFaq, outcomes.length) ?? 0,
    duplicateRate: ratio(duplicates, outcomes.length) ?? 0,
    audienceLeaks: leaks,
    noneHeld: ratio(noneHeld, none),
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
