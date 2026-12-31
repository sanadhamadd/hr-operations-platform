import "server-only";

import type { Document, ObjectId } from "mongodb";

import { collections } from "../internal/collections";
import { getDatabase } from "../internal/client";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { readerAudiences } from "./audiences";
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
  /** Null for a person since anonymised. */
  suggester: { personId: string; name: PersonName | null };
  /**
   * The FAQ as it is now, through a merge's one hop; null when no published FAQ is left. `number`
   * is its content version, to set beside faqVersionNumber; `version` is its save counter, which
   * the editor saves against and which also moves when the FAQ is marked for review.
   */
  faq: { id: string; question: string; answer: string; number: number; version: number } | null;
  /** The suggester's reason and wording and HR's note: null once the words are gone. */
  text: { reason: string; wording: string | null; decisionNote: string | null } | null;
  /** Why the words are hidden though kept; null here, set by a read that records the opening. */
  textHidden: null;
};

/** The most a member's list shows, newest first. */
export const mySuggestionsLimit = 50;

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

/**
 * One suggestion for HR to decide, or null: for anyone but HR, and for an unknown or malformed id.
 * The suggester's words are private; reading them is an opening a wrapper records.
 */
export async function suggestionForDecision(
  caps: Capabilities,
  id: string,
): Promise<SuggestionForDecision | null> {
  assertCapabilities(caps);
  if (!caps.isHr || typeof id !== "string" || !suggestionIdPattern.test(id)) return null;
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
    const [withdrawal, words, person, faq] = await Promise.all([
      collection(collections.faqSuggestionWithdrawals).findOne(
        { _id: id as never },
        { projection: { _id: 1 }, maxTimeMS: readTimeLimitMs },
      ),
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
      state: stateOf(outline, withdrawal !== null, new Date()),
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
