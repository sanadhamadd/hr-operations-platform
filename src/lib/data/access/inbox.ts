import "server-only";

import type { Document } from "mongodb";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { notifierOutboxes } from "../internal/migrations/0027-notifications";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { ReadRefused } from "./people";
import { readTimeLimitMs } from "./read-limits";
import { waitingSuggestions } from "./suggestions";

/*
 * What HR's inbox counts, and the state of notices it warns about. HR only. Every count stops at a
 * cap and reads through an index, so the reads stay small however many there are. Nothing is read
 * about who asked or suggested, nor any of their words.
 */

/** A count that stops at a cap: `more` says there were more than `count`. */
export type CappedCount = { count: number; more: boolean };

/** Past this many, the header says "or more". */
export const inboxCountCap = 10;

/** The open question groups alone, up to the cap, through the groups' state index. */
export async function openGroupCount(
  caps: Capabilities,
): Promise<{ count: number; more: boolean }> {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused("Only HR may read the inbox count.");
  const rows = await readAccessData(() =>
    getDatabase()
      .collection(collections.questionGroups)
      .find(
        { state: "open" },
        {
          projection: { _id: 1 },
          // The state index; one past the cap tells "or more" apart from exactly the cap.
          hint: "state_updatedOn",
          limit: inboxCountCap + 1,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  return { count: Math.min(rows.length, inboxCountCap), more: rows.length > inboxCountCap };
}

/**
 * The admin header's inbox count: open question groups and waiting suggestions, up to the cap.
 * The suggestions come through the queue's own read, stopped one past the cap; when that read was
 * cut short by its batch limit, the count can only say "or more".
 */
export async function inboxCount(caps: Capabilities): Promise<CappedCount> {
  const [groups, waiting] = await Promise.all([
    openGroupCount(caps),
    // Counted only: no FAQ is read for their questions.
    waitingSuggestions(caps, { stopAt: inboxCountCap + 1, questions: false }),
  ]);
  const total =
    groups.count + (groups.more ? 1 : 0) + waiting.items.length + (waiting.more ? 1 : 0);
  return {
    count: Math.min(total, inboxCountCap),
    more: total > inboxCountCap || waiting.cutShort,
  };
}

/** Past this many, a queue's heading says "or more". */
export const queueCountCap = 50;

/**
 * The open question groups and the FAQs to review, each counted up to the cap through its own
 * index. The requests queue says it is full itself, and the suggestion queue counts from its read.
 */
export async function queueCounts(
  caps: Capabilities,
): Promise<{ openGroups: CappedCount; faqsToReview: CappedCount }> {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused("Only HR may read the inbox counts.");
  return readAccessData(async () => {
    const [openGroups, faqsToReview] = await Promise.all([
      cappedCount(collections.questionGroups, { state: "open" }, "state_updatedOn"),
      cappedCount(collections.faqs, { status: "needs_review" }, "status_audiences"),
    ]);
    return { openGroups, faqsToReview };
  });
}

/** Documents matching `filter`, through `hint`, counted up to the queue cap and one past it. */
async function cappedCount(name: string, filter: Document, hint: string): Promise<CappedCount> {
  const [row] = await getDatabase()
    .collection(name)
    .aggregate([{ $match: filter }, { $limit: queueCountCap + 1 }, { $count: "found" }], {
      hint,
      maxTimeMS: readTimeLimitMs,
    })
    .toArray();
  const found = Number(row?.found ?? 0);
  return { count: Math.min(found, queueCountCap), more: found > queueCountCap };
}

/** The notifier checks in every minute; past this long without one, notices are delayed. */
export const delayedAfterMs = 5 * 60_000;
/** How long a gap the notifier saw is still warned about. */
export const gapShownMs = 7 * 86_400_000;
/** Past this many dead letters not yet redriven, the warning says "or more". */
export const deadLetterCap = 50;

/**
 * The state of notices, for HR's warnings, from the notifier's own records. `delayed`: its last
 * check-in is missing or older than five minutes. `gapSeen`: within the last seven days it saw that
 * an outbox's events may have gone before it passed them. `deadLetters`: notices it could not
 * make and has not since made, counted up to the cap. `now` is for tests; pages leave it out.
 */
export async function noticesHealth(
  caps: Capabilities,
  options: { now?: Date } = {},
): Promise<{ delayed: boolean; gapSeen: boolean; deadLetters: CappedCount }> {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused("Only HR may read the state of notices.");
  const now = options.now ?? new Date();
  return readAccessData(async () => {
    const state = getDatabase().collection<Document>(collections.notifierState);
    const [heartbeat, gaps, dead] = await Promise.all([
      state.findOne(
        { _id: "heartbeat" as never },
        { projection: { checkedAt: 1 }, maxTimeMS: readTimeLimitMs },
      ),
      state
        .find(
          {
            _id: { $in: [...notifierOutboxes] as never[] },
            gapSeenAt: { $gt: new Date(now.getTime() - gapShownMs) },
          },
          { projection: { _id: 1 }, limit: 1, maxTimeMS: readTimeLimitMs },
        )
        .toArray(),
      state
        .aggregate(
          [
            // The scan passes redriven letters too; each expires 90 days after its event, so the set
            // stays small.
            { $match: { _id: { $regex: "^dead:" }, redrivenAt: { $exists: false } } },
            { $limit: deadLetterCap + 1 },
            { $count: "found" },
          ],
          { maxTimeMS: readTimeLimitMs },
        )
        .toArray(),
    ]);
    const checkedAt = heartbeat?.checkedAt;
    const found = Number(dead[0]?.found ?? 0);
    return {
      delayed: !(checkedAt instanceof Date) || now.getTime() - checkedAt.getTime() > delayedAfterMs,
      gapSeen: gaps.length > 0,
      deadLetters: { count: Math.min(found, deadLetterCap), more: found > deadLetterCap },
    };
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
