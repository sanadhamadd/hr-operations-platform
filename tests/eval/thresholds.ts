import type { Thresholds } from "./harness";
import { metricsFor, type Outcome } from "./metrics";

/*
 * The score above which each retriever's top result counts as a confident answer, recorded in
 * every report, so a report is always read against the setting it used. One rule sets every value,
 * on the dev set only, so retrievers are compared at the same kind of cut-off rather than at
 * hand-picked ones: the lowest top score at which confidently wrong FAQs stay within 1% of the
 * questions. Each dev run checks its value still follows the rule. The scales differ: keyword
 * scores are unbounded relevance scores, vector scores are similarities from 0 to 1, and hybrid
 * scores are fused ranks from 0 to 1, where 1 is first in both lists.
 */

/** The share of questions a retriever's confident answers may get wrong with another FAQ. */
export const wrongFaqAllowance = 0.01;

export const thresholds: Record<"keyword" | "vector" | "hybrid", Thresholds> = {
  keyword: { high: 6.0998 },
  vector: { high: 0.8993 },
  // No hybrid score keeps wrong FAQs within the allowance, not even first in both lists, so the
  // rule puts its bar above every score: hybrid answers nothing confidently.
  hybrid: { high: 1.0001 },
};

/**
 * The lowest top score of `outcomes` at which the wrong-FAQ rate is within the allowance; above
 * every top score when none is.
 */
export function thresholdFor(
  outcomes: readonly Outcome[],
  allowance: number = wrongFaqAllowance,
): number {
  const tops = [
    ...new Set(outcomes.flatMap((outcome) => outcome.results.slice(0, 1).map((r) => r.score))),
  ].sort((a, b) => a - b);
  const found = tops.find(
    (high) => metricsFor(outcomes, high, () => true).wrongFaqRate <= allowance,
  );
  return found ?? (tops.length > 0 ? Math.round((tops.at(-1)! + 0.0001) * 10_000) / 10_000 : 0);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
