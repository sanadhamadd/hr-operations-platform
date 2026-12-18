import "server-only";

import { ObjectId } from "mongodb";

import {
  analyticsWindow,
  banded,
  bandedTotal,
  type BandedCount,
  type BandedTotal,
} from "../internal/analytics/banding";
import {
  answerRatePipeline,
  helpfulPipeline,
  outcomesPipeline,
} from "../internal/analytics/pipelines";
import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { questionOutcomes } from "../internal/migrations/0017-questions";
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

export type QuestionOutcome = (typeof questionOutcomes)[number];

export type OutcomeWeek = {
  /** Monday 00:00 UTC of the week. */
  weekStart: Date;
  /** Each outcome's banded count; null when the week had none. */
  outcomes: Record<QuestionOutcome, BandedCount | null>;
  total: BandedTotal;
};

/** A share of the window's questions: a whole percentage only for five questions or more. */
export type BandedShare = { percent: number } | { percent: null; countBand: "under_5" };

export type AnswerRate =
  | { enough: false }
  | {
      enough: true;
      /** Answered outright by the FAQ the match was sure of. */
      answeredOutright: BandedShare;
      /** Answered once the asker chose one of the FAQs offered. */
      answeredAfterChoice: BandedShare;
    };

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

/** Questions asked in each of the last twelve complete weeks, by outcome. */
export async function questionOutcomesByWeek(
  caps: Capabilities,
  now: Date = new Date(),
): Promise<OutcomeWeek[]> {
  assertHr(caps, "question figures");
  const window = analyticsWindow(now);
  return readAccessData(async () => {
    const rows = await questions()
      .aggregate(outcomesPipeline(window), { maxTimeMS: readTimeLimitMs })
      .toArray();
    const counts = new Map(
      rows.map((row) => [`${(row._id.week as Date).getTime()} ${row._id.outcome}`, row.count]),
    );
    return window.weekStarts.map((weekStart) => {
      const cells = questionOutcomes.map((outcome) =>
        Number(counts.get(`${weekStart.getTime()} ${outcome}`) ?? 0),
      );
      return {
        weekStart,
        outcomes: Object.fromEntries(
          questionOutcomes.map((outcome, index) => [outcome, banded(cells[index]!)]),
        ) as Record<QuestionOutcome, BandedCount | null>,
        total: bandedTotal(cells),
      };
    });
  });
}

/** How many of the window's questions were answered outright, and after a choice. */
export async function answerRate(caps: Capabilities, now: Date = new Date()): Promise<AnswerRate> {
  assertHr(caps, "question figures");
  const window = analyticsWindow(now);
  return readAccessData(async () => {
    const [row] = await questions()
      .aggregate(answerRatePipeline(window), { maxTimeMS: readTimeLimitMs })
      .toArray();
    const asks = Number(row?.asks ?? 0);
    if (asks < answerRateMinimum) return { enough: false };
    const share = (count: number): BandedShare =>
      count === 0 || count >= smallCellMinimum
        ? { percent: Math.round((count / asks) * 100) }
        : { percent: null, countBand: "under_5" };
    return {
      enough: true,
      answeredOutright: share(Number(row?.outright ?? 0)),
      answeredAfterChoice: share(Number(row?.afterChoice ?? 0)),
    };
  });
}

/** Per FAQ named, the yes and no answers to "Was this answered?" in the window. */
export async function helpfulnessByFaq(
  caps: Capabilities,
  faqIds: readonly string[],
  now: Date = new Date(),
): Promise<Record<string, Helpfulness>> {
  assertHr(caps, "answer figures");
  const ids = faqIdsOf(faqIds);
  if (ids.length === 0) return {};
  const counts = await helpfulCounts(ids, analyticsWindow(now));
  return Object.fromEntries(
    [...counts].map(([id, { yes, no }]) => [id, { yes: banded(yes), no: banded(no) }]),
  );
}

/** The FAQs named that at least five askers in the window said did not answer their question. */
export async function unhelpfulFaqIds(
  caps: Capabilities,
  faqIds: readonly string[],
  now: Date = new Date(),
): Promise<string[]> {
  assertHr(caps, "answer figures");
  const ids = faqIdsOf(faqIds);
  if (ids.length === 0) return [];
  const counts = await helpfulCounts(ids, analyticsWindow(now));
  return [...counts].filter(([, { no }]) => no >= smallCellMinimum).map(([id]) => id);
}

async function helpfulCounts(
  ids: ObjectId[],
  window: { from: Date; to: Date },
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
