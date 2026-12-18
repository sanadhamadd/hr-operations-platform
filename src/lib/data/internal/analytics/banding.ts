import { smallCellMinimum } from "../privileged/question-service";

/*
 * How HR sees a count, and over which weeks. A count is shown exactly from five up and only as
 * "under 5" below that, so a small number cannot point at one person; a zero is not shown at all.
 * A total is exact only when every cell in it is: with any cell under five it is "at least" the
 * sum of the exact cells, so a hidden cell cannot be worked out by subtraction. Time is counted
 * in whole ISO weeks (Monday 00:00 UTC), never days, and the current week, still filling, is never
 * counted.
 */

export type BandedCount =
  { count: number; countBand: "5_or_more" } | { count: null; countBand: "under_5" };

/** A count under five, with no number. */
export const underFive: BandedCount = Object.freeze({ count: null, countBand: "under_5" });

/** `n` as HR may see it, or null for none at all. */
export function banded(n: number): BandedCount | null {
  if (!Number.isInteger(n) || n < 1) return null;
  return n >= smallCellMinimum ? { count: n, countBand: "5_or_more" } : underFive;
}

export type BandedTotal = { count: number } | { atLeast: number };

/** The total of `cells` (raw counts): exact only when no cell in it is under five. */
export function bandedTotal(cells: readonly number[]): BandedTotal {
  const shown = cells.map(banded);
  const exact = shown.reduce((sum, cell) => sum + (cell?.count ?? 0), 0);
  return shown.some((cell) => cell?.countBand === "under_5")
    ? { atLeast: exact }
    : { count: exact };
}

/** How many complete weeks HR's figures look back over. */
export const analyticsWeeks = 12;
const weekMs = 7 * 86_400_000;

/**
 * The window HR's figures count: the starts of the `analyticsWeeks` complete ISO weeks before the
 * one `now` falls in, oldest first, and the end, which is the current week's start (excluded).
 */
export type AnalyticsWindow = { weekStarts: Date[]; from: Date; to: Date };

export function analyticsWindow(now: Date): AnalyticsWindow {
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  // getUTCDay: Sunday 0 ... Saturday 6; Monday starts the week.
  const sinceMonday = (new Date(day).getUTCDay() + 6) % 7;
  const to = day - sinceMonday * 86_400_000;
  const weekStarts = Array.from(
    { length: analyticsWeeks },
    (_, index) => new Date(to - (analyticsWeeks - index) * weekMs),
  );
  return { weekStarts, from: weekStarts[0]!, to: new Date(to) };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
