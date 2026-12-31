import "server-only";

import { randomUUID } from "node:crypto";

import type { Document, ObjectId } from "mongodb";

import { collections } from "../internal/collections";
import { getDatabase } from "../internal/client";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { accessLog, failureName } from "../internal/privileged/access-log";
import type { DecisionRead } from "./approvals";
import { readerAudiences } from "./audiences";
import { ReadRefused } from "./people";
import { readTimeLimitMs } from "./read-limits";

/*
 * FAQ suggestions as their sender reads them, and one suggestion as HR reads it to decide. The
 * list says what happened to each, and HR's reason for a rejection while the words are kept; it
 * never returns the sender's own reason or wording, which the list doesn't show. An FAQ merged
 * into another is named by the one it was merged into, as members are sent there.
 */

export type MySuggestion = {
  id: string;
  /**
   * The FAQ suggested on, for a link; null with the title, when the viewer can no longer read it.
   */
  faqId: string | null;
  /** The FAQ's question, through a merge's one hop; null when the viewer can no longer read it. */
  faqTitle: string | null;
  state: "pending" | "approved" | "rejected" | "expired" | "withdrawn";
  createdAt: Date;
  /** HR's reason, for a rejection whose words are still kept. */
  decisionNote: string | null;
  /** A rejection whose words have gone: HR's reason is no longer kept. */
  noteGone: boolean;
};

export type PersonName = { given: string; family: string; preferred?: string };

/** One suggestion as HR reads it to decide: the outline, the FAQ now, and the private words. */
export type SuggestionForDecision = {
  id: string;
  faqId: string;
  /** The version the suggester saw; shown beside the FAQ now, never checked. */
  faqVersionNumber: number;
  state: MySuggestion["state"];
  createdAt: Date;
  expiresAt: Date;
  /**
   * The sender; the name null for a person since anonymised. Null for a suggestion withdrawn with
   * no decision: the sender took it back, and who did is theirs.
   */
  suggester: { personId: string; name: PersonName | null } | null;
  /**
   * The FAQ as it is now, through a merge's one hop; null when no published FAQ is left. `number`
   * is its content version, to set beside faqVersionNumber; `version` is its save counter, which
   * the editor saves against and which also moves when the FAQ is marked for review.
   */
  faq: { id: string; question: string; answer: string; number: number; version: number } | null;
  /** The suggester's reason and wording and HR's note: null once the words are gone. */
  text: { reason: string; wording: string | null; decisionNote: string | null } | null;
  /** Set when the words are kept but withheld, as the opening could not be recorded. */
  textHidden: "recording_down" | null;
};

/** The most a member's list shows, newest first. */
export const mySuggestionsLimit = 50;

/** One waiting suggestion in HR's queue: never who sent it, nor any of its words. */
export type WaitingSuggestion = {
  id: string;
  faqId: string;
  /**
   * The FAQ's question as it is now, through a merge's one hop; null when no FAQ is left, or when
   * the caller asked for no questions.
   */
  question: string | null;
  createdAt: Date;
};

/**
 * HR's waiting suggestions, oldest first. `more`: there are more than `items` holds. `cutShort`:
 * the read stopped at its batch limit before finding that many, so older ones may follow and a
 * count of them can only say "or more".
 */
export type WaitingSuggestions = { items: WaitingSuggestion[]; more: boolean; cutShort: boolean };

/** HR's queue shows this many; the read looks for one more, to say there are more. */
export const waitingQueueLimit = 50;
/** Outlines read at a time; withdrawn ones are dropped from each batch. */
const waitingBatchSize = 51;
/** Batches read at most, so a long run of withdrawn suggestions can't make the read unbounded. */
const waitingBatchLimit = 10;

/** The line logged when a suggestion's words are withheld: fixed words, never an id or words. */
export const suggestionHiddenLine =
  "Access recording failed: a suggestion's words were withheld because the opening could not be logged.";

const readable = ["active", "needs_review"];
const suggestionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const collection = (name: string) => getDatabase().collection<Document>(name);
const idsOf = (rows: Document[], field = "_id") => rows.map((row) => row[field]);

/**
 * The viewer's own suggestions, newest first. A decision wins over a withdrawal made at the same
 * moment, as the decision then stands; otherwise a withdrawn one says so, and a waiting one past
 * its 90 days reads as expired. HR members don't suggest, so theirs is an empty list.
 */
export async function mySuggestions(caps: Capabilities): Promise<MySuggestion[]> {
  assertCapabilities(caps);
  const audiences = readerAudiences(caps);
  if (audiences === null) return [];
  return readAccessData(async () => {
    const outlines = await collection(collections.faqSuggestions)
      .find(
        { authUserId: caps.authUserId },
        {
          projection: { faqId: 1, state: 1, createdAt: 1, expiresAt: 1 },
          sort: { createdAt: -1 },
          limit: mySuggestionsLimit,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray();
    if (outlines.length === 0) return [];
    const ids = idsOf(outlines);
    const rejected = idsOf(outlines.filter((outline) => outline.state === "rejected"));
    const [withdrawals, notes, titles] = await Promise.all([
      collection(collections.faqSuggestionWithdrawals)
        .find({ _id: { $in: ids } }, { projection: { _id: 1 }, maxTimeMS: readTimeLimitMs })
        .toArray(),
      rejected.length === 0
        ? Promise.resolve([])
        : collection(collections.faqSuggestionTexts)
            .find(
              { _id: { $in: rejected } },
              { projection: { decisionNote: 1 }, maxTimeMS: readTimeLimitMs },
            )
            .toArray(),
      titlesOf(idsOf(outlines, "faqId"), audiences),
    ]);
    const withdrawn = new Set(withdrawals.map((row) => String(row._id)));
    const noteOf = new Map(notes.map((row) => [String(row._id), row.decisionNote]));
    const now = new Date();
    return outlines.map((outline) => {
      const id = String(outline._id);
      const state = stateOf(outline, withdrawn.has(id), now);
      const kept = noteOf.has(id);
      const note = noteOf.get(id);
      return {
        id,
        faqId: titles.has(String(outline.faqId)) ? String(outline.faqId) : null,
        faqTitle: titles.get(String(outline.faqId)) ?? null,
        state,
        createdAt: outline.createdAt as Date,
        decisionNote: state === "rejected" && typeof note === "string" ? note : null,
        noteGone: state === "rejected" && !kept,
      };
    });
  });
}

/** The state a suggestion is in, by the one rule both reads use. */
function stateOf(outline: Document, withdrawn: boolean, now: Date): MySuggestion["state"] {
  if (outline.state === "approved" || outline.state === "rejected") return outline.state;
  if (withdrawn) return "withdrawn";
  return outline.expiresAt <= now ? "expired" : "pending";
}

/** Who may see a suggestion to decide it: HR alone, by a well-formed id. */
const mayDecide = (caps: Capabilities, id: unknown): id is string =>
  caps.isHr && typeof id === "string" && suggestionIdPattern.test(id);

/**
 * One suggestion for HR to decide, or null: for anyone but HR, and for an unknown or malformed id.
 * The suggester's words are private: only openSuggestion calls this, and it records the opening.
 */
async function readForDecision(
  caps: Capabilities,
  id: unknown,
): Promise<SuggestionForDecision | null> {
  assertCapabilities(caps);
  if (!mayDecide(caps, id)) return null;
  return readAccessData(async () => {
    const outline = await collection(collections.faqSuggestions).findOne(
      { _id: id as never },
      {
        projection: {
          faqId: 1,
          faqVersionNumber: 1,
          personId: 1,
          state: 1,
          createdAt: 1,
          expiresAt: 1,
        },
        maxTimeMS: readTimeLimitMs,
      },
    );
    if (!outline) return null;
    const withdrawal = await collection(collections.faqSuggestionWithdrawals).findOne(
      { _id: id as never },
      { projection: { _id: 1 }, maxTimeMS: readTimeLimitMs },
    );
    const state = stateOf(outline, withdrawal !== null, new Date());
    // Withdrawn and not decided: the sender took the words back, so neither they nor the sender's
    // name are read. A decision that stands wins over a withdrawal, as stateOf has it.
    if (state === "withdrawn") {
      return {
        id,
        faqId: String(outline.faqId),
        faqVersionNumber: Number(outline.faqVersionNumber),
        state,
        createdAt: outline.createdAt as Date,
        expiresAt: outline.expiresAt as Date,
        suggester: null,
        faq: await faqNow(outline.faqId),
        text: null,
        textHidden: null,
      };
    }
    const [words, person, faq] = await Promise.all([
      collection(collections.faqSuggestionTexts).findOne(
        { _id: id as never },
        { projection: { reason: 1, wording: 1, decisionNote: 1 }, maxTimeMS: readTimeLimitMs },
      ),
      collection(collections.people).findOne(
        { _id: outline.personId },
        { projection: { name: 1, anonymisedAt: 1 }, maxTimeMS: readTimeLimitMs },
      ),
      faqNow(outline.faqId),
    ]);
    const name = person && !person.anonymisedAt && person.name ? person.name : null;
    return {
      id,
      faqId: String(outline.faqId),
      faqVersionNumber: Number(outline.faqVersionNumber),
      state,
      createdAt: outline.createdAt as Date,
      expiresAt: outline.expiresAt as Date,
      suggester: {
        personId: String(outline.personId),
        name: name
          ? {
              given: String(name.given ?? ""),
              family: String(name.family ?? ""),
              ...(typeof name.preferred === "string" ? { preferred: name.preferred } : {}),
            }
          : null,
      },
      faq,
      text: words
        ? {
            reason: String(words.reason),
            wording: typeof words.wording === "string" ? words.wording : null,
            decisionNote: typeof words.decisionNote === "string" ? words.decisionNote : null,
          }
        : null,
      textHidden: null,
    };
  });
}

/**
 * Writes the entry for one opening of a suggestion's words, about its sender; false, with one fixed
 * line and the failure's name logged, when it can't be written in time. The only place this module
 * records, reached only for a suggestion its viewer may see.
 */
async function recordSuggestionOpening(
  caps: Capabilities,
  id: string,
  suggesterPersonId: string,
  requestId: string,
): Promise<boolean> {
  try {
    await accessLog().recordAccess(
      { personId: caps.personId, authUserId: caps.authUserId, role: caps.role },
      "suggestion",
      id,
      suggesterPersonId,
      { requestId },
    );
    return true;
  } catch (error) {
    // The fixed line, and the failure's name alone: never its message, an id or the words.
    console.error(suggestionHiddenLine, failureName(error));
    return false;
  }
}

/**
 * HR's read behind the suggestion's decision page, with the opening recorded in the access log
 * about its sender. A suggestion withdrawn with no decision gives its outline and FAQ alone, with
 * no words and no sender, and records nothing. It fails closed: when the entry can't be written,
 * the words and HR's note are withheld (the outline, the sender and the FAQ now stay), a line is
 * logged, and textHidden tells the page to say so. Null, recording nothing, when the viewer may
 * not see the suggestion.
 */
export async function openSuggestion(
  caps: Capabilities,
  id: unknown,
): Promise<SuggestionForDecision | null> {
  const suggestion = await readForDecision(caps, id);
  if (!suggestion) return null;
  // A withdrawn suggestion shows nothing private, so there is no opening to record.
  if (suggestion.state === "withdrawn" || !suggestion.suggester) return suggestion;
  const recorded = await recordSuggestionOpening(
    caps,
    suggestion.id,
    suggestion.suggester.personId,
    randomUUID(),
  );
  return recorded
    ? suggestion
    : { ...suggestion, text: null, textHidden: suggestion.text ? "recording_down" : null };
}

/**
 * Before a decision: records that HR reads the suggestion's words, under the decision's own
 * request id, only when they may see its words, by openSuggestion's rule. "hidden" when the
 * entry can't be written, and the decision is then refused; "not_visible" records nothing and
 * tells nothing, and the service refuses the decision as it would anyway. It reads the sender,
 * never the words.
 */
export async function recordSuggestionDecisionRead(
  caps: Capabilities,
  id: unknown,
  { requestId }: { requestId: string },
): Promise<DecisionRead> {
  assertCapabilities(caps);
  if (!mayDecide(caps, id)) return { opening: "not_visible" };
  const outline = await readAccessData(() =>
    collection(collections.faqSuggestions).findOne(
      { _id: id as never },
      { projection: { personId: 1, state: 1 }, maxTimeMS: readTimeLimitMs },
    ),
  );
  if (!outline) return { opening: "not_visible" };
  // Withdrawn and not decided: no words to read, and the service refuses the decision.
  const decided = outline.state === "approved" || outline.state === "rejected";
  const withdrawn =
    !decided &&
    (await readAccessData(() =>
      collection(collections.faqSuggestionWithdrawals).findOne(
        { _id: id as never },
        { projection: { _id: 1 }, maxTimeMS: readTimeLimitMs },
      ),
    )) !== null;
  if (withdrawn) return { opening: "not_visible" };
  const recorded = await recordSuggestionOpening(caps, id, String(outline.personId), requestId);
  return { opening: recorded ? "recorded" : "hidden" };
}

/**
 * HR's queue of waiting suggestions, and the inbox count's share of it: pending outlines not past
 * their 90 days, soonest to expire first (which is oldest first), through the queue index. They
 * are read in batches, each resuming after the last (expiresAt, _id) pair since two outlines can
 * share an expiresAt; each batch's withdrawn ones are dropped by their ids alone. The read stops
 * once it has found `stopAt` (one past what the caller shows, so it can say "more"), or after ten
 * batches. Only the FAQ, the time and the id are read: never who sent it, nor any words. A caller
 * that only counts passes `questions: false`, and no FAQ is read.
 */
export async function waitingSuggestions(
  caps: Capabilities,
  options: { stopAt?: number; questions?: boolean } = {},
): Promise<WaitingSuggestions> {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused("Only HR may read the suggestion queue.");
  const stopAt = options.stopAt ?? waitingQueueLimit + 1;
  if (!Number.isInteger(stopAt) || stopAt < 2 || stopAt > waitingQueueLimit + 1) {
    throw new RangeError("stopAt must be a whole number from 2 to 51.");
  }
  return readAccessData(async () => {
    const now = new Date();
    const found: Document[] = [];
    let after: Document | null = null;
    let ended = false;
    for (let batch = 0; batch < waitingBatchLimit && found.length < stopAt; batch += 1) {
      // Resuming, each branch is a range of the index alone, so the scan fetches only the rows it
      // returns; the last pair was unexpired, so every row after it is too.
      const filter: Document = after
        ? {
            $or: [
              { state: "pending", expiresAt: { $gt: after.expiresAt } },
              { state: "pending", expiresAt: after.expiresAt, _id: { $gt: after._id } },
            ],
          }
        : { state: "pending", expiresAt: { $gt: now } };
      const rows = await collection(collections.faqSuggestions)
        .find(filter, {
          projection: { faqId: 1, createdAt: 1, expiresAt: 1 },
          sort: { expiresAt: 1, _id: 1 },
          hint: "state_expiresAt_id",
          limit: waitingBatchSize,
          maxTimeMS: readTimeLimitMs,
        })
        .toArray();
      if (rows.length > 0) {
        const withdrawn = new Set(
          (
            await collection(collections.faqSuggestionWithdrawals)
              .find(
                { _id: { $in: idsOf(rows) } },
                { projection: { _id: 1 }, maxTimeMS: readTimeLimitMs },
              )
              .toArray()
          ).map((row) => String(row._id)),
        );
        found.push(...rows.filter((row) => !withdrawn.has(String(row._id))));
      }
      if (rows.length < waitingBatchSize) {
        ended = true;
        break;
      }
      after = rows[rows.length - 1]!;
    }
    const shown = found.slice(0, stopAt - 1);
    const questions =
      options.questions === false
        ? new Map<string, string>()
        : await questionsOf(idsOf(shown, "faqId"));
    return {
      items: shown.map((row) => ({
        id: String(row._id),
        faqId: String(row.faqId),
        question: questions.get(String(row.faqId)) ?? null,
        createdAt: row.createdAt as Date,
      })),
      more: found.length >= stopAt,
      cutShort: found.length < stopAt && !ended,
    };
  });
}

/**
 * The questions of FAQs by id, for HR, who may read every FAQ: a merged one by the FAQ it was
 * merged into, one hop, as the suggestion's page names it; none when no published FAQ is left.
 */
async function questionsOf(faqIds: unknown[]): Promise<Map<string, string>> {
  const questions = new Map<string, string>();
  if (faqIds.length === 0) return questions;
  const rows = await collection(collections.faqs)
    .find(
      { _id: { $in: faqIds as ObjectId[] } },
      { projection: { question: 1, status: 1, mergedInto: 1 }, maxTimeMS: readTimeLimitMs },
    )
    .toArray();
  const merged = rows.filter((row) => row.status === "merged" && row.mergedInto);
  const survivors =
    merged.length === 0
      ? []
      : await collection(collections.faqs)
          .find(
            { _id: { $in: idsOf(merged, "mergedInto") }, status: { $in: readable } },
            { projection: { question: 1 }, maxTimeMS: readTimeLimitMs },
          )
          .toArray();
  const survivor = new Map(survivors.map((row) => [String(row._id), String(row.question)]));
  for (const row of rows) {
    if (readable.includes(String(row.status))) questions.set(String(row._id), String(row.question));
    else if (row.status === "merged") {
      const question = survivor.get(String(row.mergedInto));
      if (question !== undefined) questions.set(String(row._id), question);
    }
  }
  return questions;
}

/** An FAQ as it is now, following a merge one hop; null when no published FAQ is left. */
async function faqNow(faqId: unknown): Promise<SuggestionForDecision["faq"]> {
  const projection = { question: 1, answer: 1, current: 1, version: 1, status: 1, mergedInto: 1 };
  let row = await collection(collections.faqs).findOne(
    { _id: faqId as ObjectId },
    { projection, maxTimeMS: readTimeLimitMs },
  );
  if (row?.status === "merged") {
    row = await collection(collections.faqs).findOne(
      { _id: row.mergedInto, status: { $in: readable } },
      { projection, maxTimeMS: readTimeLimitMs },
    );
  }
  if (!row || !readable.includes(String(row.status))) return null;
  return {
    id: String(row._id),
    question: String(row.question),
    answer: String(row.answer),
    number: Number(row.current.number),
    version: Number(row.version),
  };
}

/**
 * Each FAQ's question as the viewer may read it: their audiences only, and a merged FAQ by the one
 * it was merged into, one hop, when that one is readable.
 */
async function titlesOf(faqIds: unknown[], audiences: string[]): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const rows = await collection(collections.faqs)
    .find(
      { _id: { $in: faqIds as ObjectId[] }, audiences: { $in: audiences } },
      { projection: { question: 1, status: 1, mergedInto: 1 }, maxTimeMS: readTimeLimitMs },
    )
    .toArray();
  const merged = rows.filter((row) => row.status === "merged" && row.mergedInto);
  const survivors =
    merged.length === 0
      ? []
      : await collection(collections.faqs)
          .find(
            {
              _id: { $in: idsOf(merged, "mergedInto") },
              status: { $in: readable },
              audiences: { $in: audiences },
            },
            { projection: { question: 1 }, maxTimeMS: readTimeLimitMs },
          )
          .toArray();
  const survivorTitle = new Map(survivors.map((row) => [String(row._id), String(row.question)]));
  for (const row of rows) {
    if (readable.includes(String(row.status))) titles.set(String(row._id), String(row.question));
    else if (row.status === "merged") {
      const title = survivorTitle.get(String(row.mergedInto));
      if (title !== undefined) titles.set(String(row._id), title);
    }
  }
  return titles;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
