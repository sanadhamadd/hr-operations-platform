import type { Outcome } from "./metrics";

/*
 * Checks that could hold back a confident answer, measured on the dev set only, to show what
 * each would do to high-band precision and to how many questions are still answered. Nothing here
 * sets a value: a guard is chosen and set where the answer is shown, and confirmed on the holdout.
 */

export type GuardRow = {
  guard: string;
  /** The share of all questions answered: a confident top result that the guard lets through. */
  answered: number;
  /** Of those answers, the share that are the target. */
  precision: number | null;
};

/** Margins, fixed in advance, by which the top result must lead the second. */
export const margins = [0.02, 0.04, 0.06] as const;

const ratio = (part: number, whole: number) =>
  whole === 0 ? null : Math.round((part / whole) * 10_000) / 10_000;

/** What answering only when `passes` holds does to `outcomes` at threshold `high`. */
export function guarded(
  guard: string,
  outcomes: readonly Outcome[],
  high: number,
  passes: (outcome: Outcome) => boolean,
): GuardRow {
  const answered = outcomes.filter(
    (outcome) =>
      outcome.results[0] !== undefined && outcome.results[0].score >= high && passes(outcome),
  );
  const right = answered.filter((outcome) => outcome.results[0]!.key === outcome.expect).length;
  return {
    guard,
    answered: ratio(answered.length, outcomes.length) ?? 0,
    precision: ratio(right, answered.length),
  };
}

/**
 * The rows for `outcomes` at `high`: no guard, each margin, and agreement with `other`, the same
 * questions asked of another retriever, whose top result must be the same source.
 */
export function guardRows(
  outcomes: readonly Outcome[],
  high: number,
  other: { name: string; outcomes: readonly Outcome[] },
): GuardRow[] {
  const otherTop = new Map(other.outcomes.map((outcome) => [outcome.id, outcome.results[0]?.key]));
  return [
    guarded("none", outcomes, high, () => true),
    ...margins.map((margin) =>
      guarded(`leads the second by ${margin}`, outcomes, high, (outcome) => {
        const [top, second] = outcome.results;
        return top!.score - (second?.score ?? 0) >= margin - 1e-9;
      }),
    ),
    guarded(`${other.name} search agrees`, outcomes, high, (outcome) => {
      return otherTop.get(outcome.id) === outcome.results[0]!.key;
    }),
  ];
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
