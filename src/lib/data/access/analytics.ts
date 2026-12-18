import "server-only";

import { ObjectId } from "mongodb";

import {
  analyticsWindow,
  banded,
  bandedTotal,
  type AnalyticsWindow,
  type BandedCount,
  type BandedTotal,
} from "../internal/analytics/banding";
import { askedAs, helpfulPipeline, outcomesPipeline } from "../internal/analytics/pipelines";
import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { smallCellMinimum } from "../internal/privileged/question-service";
import { ReadRefused } from "./people";
import { readTimeLimitMs } from "./read-limits";

/*
 * HR's figures about questions, for the analytics page and the inbox. Each is an aggregation over
 * the anonymous question records alone, by an index, within the read time limit: never the words,
 * who asked, a person, a department or a group. Every count is banded (exact from five up, "under
 * 5" below, nothing for zero), totals never give away a hidden cell, and time is whole weeks over
 * the last complete twelve, never a day. A figure that cannot be read in time is DataUnavailable,
 * so the page shows the rest without it.
 */

export type AskedAs = (typeof askedAs)[number];

export type OutcomeWeek = {
  /** Monday 00:00 UTC of the week. */
  weekStart: Date;
  /**
   * Each banded count of how the week's questions were asked: answered outright, offered FAQs to
   * choose from, or not answered; null when the week had none. What happened after (a choice, a
   * send to HR) is not counted, as it would change a week's cells after the week was read.
   */
  outcomes: Record<AskedAs, BandedCount | null>;
  total: BandedTotal;
};

/**
 * The share of the window's questions answered outright, as a whole percentage. A rate is a count
 * divided by a total, so it is shown only when neither can be used to work out a hidden cell: the
 * window must hold at least twenty questions (too_few otherwise), and no cell of the weekly table
 * may be under five (small_weeks otherwise). Both are taken from the weekly table itself, so the
 * rate never says more than the table, and never changes once read.
 */
export type AnswerRate =
  | { enough: false; reason: "too_few" | "small_weeks" }
  | { enough: true; answeredOutright: { percent: number } };

export type Helpfulness = { yes: BandedCount | null; no: BandedCount | null };

/** The fewest questions in the window for which a rate is shown at all. */
export const answerRateMinimum = 20;
/** The most FAQs one figure is read for: a page of HR's FAQ list. */
const faqLimit = 200;

function assertHr(caps: Capabilities, what: string): void {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused(`Only HR may read ${what}.`);
}

const questions = () => getDatabase().collection(collections.questions);

/** The FAQ ids given, well formed and distinct, at most a page of them. */
function faqIdsOf(value: unknown): ObjectId[] {
  const valid = (Array.isArray(value) ? value : []).filter(
    (id): id is string => typeof id === "string" && /^[0-9a-f]{24}$/.test(id),
  );
  return [...new Set(valid)].slice(0, faqLimit).map((id) => new ObjectId(id));
}

/** Each week's raw count of each way of asking, in order; read, never returned as is. */
async function weeklyCells(window: AnalyticsWindow): Promise<number[][]> {
  const rows = await questions()
    .aggregate(outcomesPipeline(window), { maxTimeMS: readTimeLimitMs })
    .toArray();
  const counts = new Map(
    rows.map((row) => [`${(row._id.week as Date).getTime()} ${row._id.askedAs}`, row.count]),
  );
  return window.weekStarts.map((weekStart) =>
    askedAs.map((way) => Number(counts.get(`${weekStart.getTime()} ${way}`) ?? 0)),
  );
}

/** Whether `n` is shown exactly: none at all, or five and more. */
const exact = (n: number) => n === 0 || n >= smallCellMinimum;

/** Questions asked in each of the last twelve complete weeks, by how they were asked. */
export async function questionOutcomesByWeek(caps: Capabilities): Promise<OutcomeWeek[]> {
  assertHr(caps, "question figures");
  const window = analyticsWindow(new Date());
  return readAccessData(async () => {
    const weeks = await weeklyCells(window);
    return window.weekStarts.map((weekStart, week) => {
      const cells = weeks[week]!;
      return {
        weekStart,
        outcomes: Object.fromEntries(
          askedAs.map((way, index) => [way, banded(cells[index]!)]),
        ) as Record<AskedAs, BandedCount | null>,
        total: bandedTotal(cells),
      };
    });
  });
}

/** The share of the window's questions answered outright, when that gives nothing away. */
export async function answerRate(caps: Capabilities): Promise<AnswerRate> {
  assertHr(caps, "question figures");
  const window = analyticsWindow(new Date());
  return readAccessData(async () => {
    const cells = (await weeklyCells(window)).flat();
    const asks = cells.reduce((sum, cell) => sum + cell, 0);
    if (asks < answerRateMinimum) return { enough: false, reason: "too_few" };
    if (!cells.every(exact)) return { enough: false, reason: "small_weeks" };
    const answered = cells.filter((_, index) => askedAs[index % askedAs.length] === "answered");
    const outright = answered.reduce((sum, cell) => sum + cell, 0);
    return { enough: true, answeredOutright: { percent: Math.round((outright / asks) * 100) } };
  });
}

/**
 * Per FAQ named, the yes and no answers to "Was this answered?" given in the window. They are
 * counted by the week each was given, so a complete week's figures never change after it ends.
 */
export async function helpfulnessByFaq(
  caps: Capabilities,
  faqIds: readonly string[],
): Promise<Record<string, Helpfulness>> {
  assertHr(caps, "answer figures");
  const ids = faqIdsOf(faqIds);
  if (ids.length === 0) return {};
  const counts = await helpfulCounts(ids, analyticsWindow(new Date()));
  return Object.fromEntries(
    [...counts].map(([id, { yes, no }]) => [id, { yes: banded(yes), no: banded(no) }]),
  );
}

/**
 * The FAQs named that at least five askers said, in the window, did not answer their question; by
 * complete weeks, so an FAQ is added once a week and never at the moment of one more "no".
 */
export async function unhelpfulFaqIds(
  caps: Capabilities,
  faqIds: readonly string[],
): Promise<string[]> {
  assertHr(caps, "answer figures");
  const ids = faqIdsOf(faqIds);
  if (ids.length === 0) return [];
  const counts = await helpfulCounts(ids, analyticsWindow(new Date()));
  return [...counts].filter(([, { no }]) => no >= smallCellMinimum).map(([id]) => id);
}

async function helpfulCounts(
  ids: ObjectId[],
  window: AnalyticsWindow,
): Promise<Map<string, { yes: number; no: number }>> {
  return readAccessData(async () => {
    const rows = await questions()
      .aggregate(helpfulPipeline(ids, window), { maxTimeMS: readTimeLimitMs })
      .toArray();
    const counts = new Map<string, { yes: number; no: number }>();
    for (const row of rows) {
      const id = String(row._id.faqId);
      const entry = counts.get(id) ?? { yes: 0, no: 0 };
      if (row._id.helpful === true) entry.yes += Number(row.count);
      else if (row._id.helpful === false) entry.no += Number(row.count);
      counts.set(id, entry);
    }
    return counts;
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
