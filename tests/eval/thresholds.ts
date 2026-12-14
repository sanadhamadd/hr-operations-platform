import type { Thresholds } from "./harness";

/*
 * The score above which each retriever's top result counts as a confident answer, chosen on the
 * dev set and recorded in every report, so a report is always read against the setting it used.
 * Keyword scores are unbounded relevance scores, so its value is not comparable with a vector
 * retriever's similarity.
 */
export const thresholds: Record<string, Thresholds> = {
  keyword: { high: 4 },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
