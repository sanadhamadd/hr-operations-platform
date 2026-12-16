import "server-only";

import type { Document } from "mongodb";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { smallCellMinimum } from "../internal/privileged/question-service";
import { ReadRefused } from "./people";
import { readTimeLimitMs } from "./read-limits";

/*
 * Questions people asked. An asker reads their own questions while the words are kept; HR reads
 * the groups of unanswered questions, each with a count and one member's words. A count under five
 * is never shown, only that it is under five, so a small group cannot point at one person. Nothing
 * here names who asked a question in a group, and nothing carries an FAQ, its status, a search
 * result, a score or a vector.
 */

export type MyQuestion = {
  id: string;
  text: string;
  /** The UTC day it was asked. */
  askedOn: Date;
  outcome: "answered" | "possible" | "not_answered" | "sent_to_hr";
};

export type QuestionGroupListing = {
  id: string;
  state: "open" | "resolved";
  /** How many asked it, when five or more; null below that. */
  count: number | null;
  /** "5_or_more" with a count, "under_5" without one. */
  countBand: "under_5" | "5_or_more";
  createdOn: Date;
  updatedOn: Date;
  /** The representative's words, another member's once those expire, or null when none are kept. */
  representative: string | null;
};

const listLimit = 200;
/** The most members read to find words for groups whose representative's have expired. */
const memberLimit = 1_000;
const states = ["open", "resolved"];

const collection = (name: string) => getDatabase().collection(name);

/** The viewer's own questions, newest first, while their words are kept. */
export async function myQuestions(caps: Capabilities): Promise<MyQuestion[]> {
  assertCapabilities(caps);
  return readAccessData(async () => {
    const texts = await collection(collections.questionTexts)
      .find(
        { askedBy: caps.authUserId, expiresAt: { $gt: new Date() } },
        {
          projection: { text: 1, askedOn: 1 },
          sort: { expiresAt: -1 },
          limit: listLimit,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray();
    if (texts.length === 0) return [];
    const questions = await collection(collections.questions)
      .find(
        { _id: { $in: texts.map((text) => text._id) } },
        { projection: { outcome: 1 }, limit: listLimit, maxTimeMS: readTimeLimitMs },
      )
      .toArray();
    const outcomes = new Map(questions.map((question) => [String(question._id), question.outcome]));
    return texts.flatMap((text) => {
      const outcome = outcomes.get(String(text._id));
      return outcome
        ? [
            {
              id: String(text._id),
              text: String(text.text),
              askedOn: text.askedOn as Date,
              outcome,
            },
          ]
        : [];
    });
  });
}

/** HR's list of question groups, most recently joined first, optionally of one state. */
export async function questionGroups(
  caps: Capabilities,
  filter: { state?: string } = {},
): Promise<QuestionGroupListing[]> {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused("Only HR may read question groups.");
  const query: Document = {};
  if (typeof filter.state === "string" && states.includes(filter.state)) {
    query.state = filter.state;
  }
  return readAccessData(async () => {
    const groups = await collection(collections.questionGroups)
      .find(query, {
        projection: {
          state: 1,
          count: 1,
          representativeId: 1,
          createdOn: 1,
          updatedOn: 1,
        },
        sort: { updatedOn: -1, _id: 1 },
        limit: listLimit,
        maxTimeMS: readTimeLimitMs,
      })
      .toArray();
    const words = await representatives(groups);
    return groups.map((group) => ({
      id: String(group._id),
      state: group.state,
      ...(Number(group.count) >= smallCellMinimum
        ? { count: Number(group.count), countBand: "5_or_more" as const }
        : { count: null, countBand: "under_5" as const }),
      createdOn: group.createdOn as Date,
      updatedOn: group.updatedOn as Date,
      representative: words.get(String(group._id)) ?? null,
    }));
  });
}

/**
 * Each group's words: its representative's while kept, otherwise the newest member's still kept.
 * Only words are read, never who asked them.
 */
async function representatives(groups: Document[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (groups.length === 0) return found;
  const at = new Date();
  const kept = (ids: string[]) =>
    collection(collections.questionTexts)
      .find(
        { _id: { $in: ids as never[] }, expiresAt: { $gt: at } },
        {
          projection: { text: 1 },
          sort: { expiresAt: -1 },
          limit: memberLimit,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray();

  const byRepresentative = new Map(
    groups.map((group) => [String(group.representativeId), String(group._id)]),
  );
  for (const text of await kept([...byRepresentative.keys()])) {
    found.set(String(byRepresentative.get(String(text._id))), String(text.text));
  }

  const missing = groups.filter((group) => !found.has(String(group._id)));
  if (missing.length === 0) return found;
  const members = await collection(collections.questions)
    .find(
      { groupId: { $in: missing.map((group) => group._id) } },
      { projection: { groupId: 1 }, limit: memberLimit, maxTimeMS: readTimeLimitMs },
    )
    .toArray();
  const groupOf = new Map(members.map((member) => [String(member._id), String(member.groupId)]));
  // Newest first, so the first kept words seen for a group are its newest member's.
  for (const text of await kept([...groupOf.keys()])) {
    const groupId = String(groupOf.get(String(text._id)));
    if (!found.has(groupId)) found.set(groupId, String(text.text));
  }
  return found;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
