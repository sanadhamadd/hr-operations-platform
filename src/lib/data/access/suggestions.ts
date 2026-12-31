import "server-only";

import type { Document, ObjectId } from "mongodb";

import { collections } from "../internal/collections";
import { getDatabase } from "../internal/client";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { readerAudiences } from "./audiences";
import { readTimeLimitMs } from "./read-limits";

/*
 * FAQ suggestions as their sender reads them. The list says what happened to each, and HR's
 * reason for a rejection while the words are kept; it never returns the sender's own reason or
 * wording, which the list doesn't show. An FAQ merged into another is named by the one it was
 * merged into, as members are sent there.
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

/** The most a member's list shows, newest first. */
export const mySuggestionsLimit = 50;

const readable = ["active", "needs_review"];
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
      const decided = outline.state === "approved" || outline.state === "rejected";
      const state: MySuggestion["state"] = decided
        ? outline.state
        : withdrawn.has(id)
          ? "withdrawn"
          : outline.expiresAt <= now
            ? "expired"
            : "pending";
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
