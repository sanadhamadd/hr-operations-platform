import "server-only";

import { randomUUID } from "node:crypto";

import type { Document, ObjectId } from "mongodb";

import { assertFreshProof, sensitiveChangeFreshSeconds, type FreshProof } from "@/lib/auth/session";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import {
  assertCapabilities,
  DataUnavailable,
  readAccessData,
  type Capabilities,
} from "../internal/policy";
import { banded, underFive } from "../internal/analytics/banding";
import { accessLog, failureName } from "../internal/privileged/access-log";
import { questionService, QuestionServiceError } from "../internal/privileged/question-service";
import { actingUserFor } from "./acting-user";
import { readerAudiences } from "./audiences";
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
  /**
   * The answer given may have changed since: its FAQ has a newer version or was merged, or a
   * policy it cited was published again or withdrawn. A newer version may carry no new words, as
   * when HR confirms an FAQ a policy change flagged. False unless the question was answered.
   */
  answerChanged: boolean;
  /** The FAQ that answered it can no longer be read by the asker. False unless answered. */
  answerGone: boolean;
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
/** How many ids one lookup names, so no lookup's limit can leave any of them out. */
const lookupBatch = 200;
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
        {
          projection: { outcome: 1, faqId: 1, citations: 1 },
          limit: listLimit,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray();
    const byId = new Map(questions.map((question) => [String(question._id), question]));
    const states = await answerStates(
      caps,
      questions.filter((question) => question.outcome === "answered"),
    );
    return texts.flatMap((text) => {
      const question = byId.get(String(text._id));
      if (!question) return [];
      const state = states.get(String(question._id)) ?? { changed: false, gone: false };
      return [
        {
          id: String(text._id),
          text: String(text.text),
          askedOn: text.askedOn as Date,
          outcome: question.outcome,
          answerChanged: state.changed,
          answerGone: state.gone,
        },
      ];
    });
  });
}

/** The ids given, each once, compared as strings; the first value of each is kept. */
function distinct<T>(ids: readonly T[]): T[] {
  const seen = new Map<string, T>();
  for (const id of ids) if (!seen.has(String(id))) seen.set(String(id), id);
  return [...seen.values()];
}

/** `ids` in batches of lookupBatch, so each read can return every one it names. */
function batches<T>(ids: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < ids.length; at += lookupBatch) out.push(ids.slice(at, at + lookupBatch));
  return out;
}

/**
 * Whether each answered question's answer may have changed or is gone, from what it recorded and
 * what is current, read now for the asker. The FAQ is read through the asker's own audience rule:
 * one the asker can no longer read is gone, as is one merged into an FAQ the asker cannot read. A
 * newer FAQ version, a merge since, or a cited policy published again (or no longer published) is
 * a change. The citations compared are those recorded from the answer the asker was shown, never
 * checked again here. An answer recorded without citations has nothing to compare, and a question
 * keeps only the day it was asked, so it can only be gone, never changed. A cited policy id that
 * matches no policy is unknown, not a change. Gone wins over changed.
 */
async function answerStates(
  caps: Capabilities,
  answered: readonly Document[],
): Promise<Map<string, { changed: boolean; gone: boolean }>> {
  const states = new Map<string, { changed: boolean; gone: boolean }>();
  if (answered.length === 0) return states;
  const audiences = readerAudiences(caps);
  const audience = audiences ? { audiences: { $in: audiences } } : {};
  const citationsOf = (question: Document): Document[] =>
    Array.isArray(question.citations) ? question.citations : [];
  const faqIds = distinct(answered.flatMap((question) => (question.faqId ? [question.faqId] : [])));
  const policyIds = distinct(
    answered.flatMap((question) =>
      citationsOf(question).flatMap((citation) =>
        citation.kind === "policy_section" ? [citation.policyId] : [],
      ),
    ),
  );

  const faqs = await collection(collections.faqs)
    .find(
      { _id: { $in: faqIds }, ...audience },
      {
        projection: { version: 1, status: 1, mergedInto: 1 },
        limit: listLimit,
        maxTimeMS: readTimeLimitMs,
      },
    )
    .toArray();
  const targetIds = distinct(
    faqs.flatMap((faq) => (faq.status === "merged" ? [faq.mergedInto] : [])),
  );
  const targets =
    targetIds.length === 0
      ? []
      : await collection(collections.faqs)
          .find(
            {
              _id: { $in: targetIds },
              status: { $in: ["active", "needs_review"] },
              ...audience,
            },
            { projection: { _id: 1 }, limit: listLimit, maxTimeMS: readTimeLimitMs },
          )
          .toArray();
  const policies: Document[] = [];
  for (const batch of batches(policyIds)) {
    policies.push(
      ...(await collection(collections.policies)
        .find(
          { _id: { $in: batch } },
          {
            projection: { "published.versionId": 1 },
            limit: lookupBatch,
            maxTimeMS: readTimeLimitMs,
          },
        )
        .toArray()),
    );
  }

  const faqById = new Map(faqs.map((faq) => [String(faq._id), faq]));
  const readableTargets = new Set(targets.map((target) => String(target._id)));
  // A policy read with no published version was withdrawn; one not read at all is unknown.
  const published = new Map(
    policies.map((policy) => [
      String(policy._id),
      (policy.published?.versionId as ObjectId | undefined) ?? null,
    ]),
  );
  for (const question of answered) {
    const faq = question.faqId ? faqById.get(String(question.faqId)) : undefined;
    const merged = faq?.status === "merged";
    const gone = !faq || (merged && !readableTargets.has(String(faq.mergedInto)));
    const citations = citationsOf(question);
    const [own, ...sections] = citations;
    const changed =
      !gone &&
      citations.length > 0 &&
      (merged ||
        (own?.kind === "faq" && Number(faq.version) > Number(own.version)) ||
        sections.some((citation) => {
          const key = String(citation.policyId);
          if (!published.has(key)) return false;
          const current = published.get(key);
          return !current || String(current) !== String(citation.versionId);
        }));
    states.set(String(question._id), { changed, gone });
  }
  return states;
}

const groupIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * HR's list of question groups, most recently joined first, optionally of one state or the one
 * group with `id`, in any state and however far down the list it is. An id that isn't a group's
 * reads nothing.
 */
export async function questionGroups(
  caps: Capabilities,
  filter: { state?: string; id?: string } = {},
): Promise<QuestionGroupListing[]> {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused("Only HR may read question groups.");
  const query: Document = {};
  if (typeof filter.state === "string" && states.includes(filter.state)) {
    query.state = filter.state;
  }
  if (filter.id !== undefined) {
    if (typeof filter.id !== "string" || !groupIdPattern.test(filter.id)) return [];
    query._id = filter.id;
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
      // A group holds at least one question, so its count is never left out.
      ...(banded(Number(group.count)) ?? underFive),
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

/** How recent the code behind closing a question group must be, in seconds. */
export const freshGroupClose = sensitiveChangeFreshSeconds;

export type GroupCloseRefusalCode = QuestionServiceError["code"] | "unavailable";

/** A close the service or the data layer refused; the action maps the code to its message. */
export class GroupCloseRefused extends Error {
  constructor(
    readonly code: GroupCloseRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "GroupCloseRefused";
  }
}

/**
 * HR closes an open question group without an FAQ, giving a reason, which the audit event keeps.
 * Nobody is told. Needs a recent code; refused with "conflict" when the group was already
 * resolved.
 */
export async function closeGroup(
  proof: FreshProof,
  caps: Capabilities,
  groupId: string,
  reason: string,
  options: { requestId: string },
): Promise<void> {
  assertCapabilities(caps);
  assertFreshProof(proof, caps, freshGroupClose);
  if (!caps.isHr) {
    throw new GroupCloseRefused("not_authorized", "Only HR members may close question groups.");
  }
  try {
    await questionService().resolveGroup(actingUserFor(caps), groupId, {
      reason,
      requestId: options.requestId,
    });
  } catch (error) {
    if (error instanceof QuestionServiceError) {
      throw new GroupCloseRefused(error.code, error.message);
    }
    if (error instanceof DataUnavailable) {
      throw new GroupCloseRefused("unavailable", "The records could not be reached.");
    }
    throw error;
  }
}

/** A question group as HR opens it to read its questions, with the opening recorded. */
export type OpenedGroup = {
  id: string;
  /** False once the group was answered or closed. */
  open: boolean;
  createdOn: Date;
  /** The words the inbox shows for the group, or null when none are kept or while hidden. */
  representative: string | null;
  /**
   * Each kept wording once, in alphabetical order, at most groupQuestionLimit: no ids, dates,
   * askers, repeats or order of asking, and nothing for a question whose words are gone. Null for a
   * group the inbox shows as under five, and while hidden.
   */
  questions: string[] | null;
  /** More wordings are kept than the ones shown. False while hidden. */
  more: boolean;
  /**
   * The inbox shows the group's figure as under five, so only the representative is shown: a list,
   * one line a question, would give the exact count. False while hidden.
   */
  few: boolean;
  /** Set while the access log can't record the opening: every word is withheld. */
  wordsHidden: "recording_down" | null;
};

/** The most questions one opening shows. */
export const groupQuestionLimit = 200;
/** The most of a group's questions one opening looks through for kept words. */
export const groupMemberLimit = 2_000;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The line logged when a group's words are withheld: fixed words, never an id or the words. */
export const wordsHiddenLine =
  "Access recording failed: a question group's words were withheld because the opening could not be logged.";

/**
 * HR's read behind the group's questions page: the group's kept wordings, each once, in
 * alphabetical order, so neither repeats nor order say how many asked or when, with the opening
 * recorded in the access log. A group the inbox shows as under five gives its representative
 * alone, by the inbox's own rule. The words may be several people's, so the entry names no
 * subject. It fails closed: when the entry can't be written every word is withheld, a line is
 * logged, and wordsHidden tells the page to say so; the group can still be closed. A resolved
 * group is read and recorded the same way while its words are kept. Null, recording nothing, for
 * an id that is not a UUID or a missing group. Only words are read, never who asked them.
 * `memberLimit` lowers how many questions are looked through, for tests; it can't raise it.
 */
export async function openGroupQuestions(
  caps: Capabilities,
  id: unknown,
  { memberLimit: requested = groupMemberLimit }: { memberLimit?: number } = {},
): Promise<OpenedGroup | null> {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused("Only HR may read a group's questions.");
  if (typeof id !== "string" || !uuidPattern.test(id)) return null;
  const limit = Math.max(1, Math.min(Math.trunc(Number(requested)) || 1, groupMemberLimit));
  const read = await readAccessData(async () => {
    const group = await collection(collections.questionGroups).findOne(
      { _id: id as never },
      {
        projection: { state: 1, count: 1, representativeId: 1, createdOn: 1 },
        maxTimeMS: readTimeLimitMs,
      },
    );
    if (!group) return null;
    const representative = (await representatives([group])).get(id) ?? null;
    // The inbox's own figure: under five, and a list's length would give the exact count.
    const few = (banded(Number(group.count)) ?? underFive).countBand === "under_5";
    if (few) return { group, few, words: [], representative, beyond: false };
    const found = await collection(collections.questions)
      .find(
        { groupId: id },
        {
          projection: { _id: 1 },
          sort: { askedOn: 1, _id: 1 },
          hint: "groupId",
          // One past the limit, to tell a group that has more questions than are looked through.
          limit: limit + 1,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray();
    const beyond = found.length > limit;
    const members = found.slice(0, limit);
    // Kept wordings, each once, a batch of ids at a time, until one more than is shown.
    const at = new Date();
    const wordings = new Set<string>();
    for (let start = 0; start < members.length && wordings.size <= groupQuestionLimit;) {
      const ids = members.slice(start, start + lookupBatch).map((member) => member._id);
      start += lookupBatch;
      const texts = await collection(collections.questionTexts)
        .find(
          { _id: { $in: ids as never[] }, expiresAt: { $gt: at } },
          {
            projection: { text: 1, askedOn: 1 },
            sort: { askedOn: 1, _id: 1 },
            maxTimeMS: readTimeLimitMs,
          },
        )
        .toArray();
      for (const text of texts) {
        if (typeof text.text === "string" && text.text.trim() !== "") wordings.add(text.text);
      }
    }
    const words = [...wordings].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return { group, few, words, representative, beyond };
  });
  if (!read) return null;
  const { group, few, words, representative, beyond } = read;
  const opened = {
    id,
    open: group.state === "open",
    createdOn: group.createdOn as Date,
  };
  try {
    await accessLog().recordAccess(
      { personId: caps.personId, authUserId: caps.authUserId, role: caps.role },
      "question_group",
      id,
      null,
      { requestId: randomUUID() },
    );
  } catch (error) {
    // The fixed line, and the failure's name alone: never its message, the id or the words.
    console.error(wordsHiddenLine, failureName(error));
    return {
      ...opened,
      representative: null,
      questions: null,
      more: false,
      few: false,
      wordsHidden: "recording_down",
    };
  }
  return {
    ...opened,
    representative,
    questions: few ? null : words.slice(0, groupQuestionLimit),
    // More kept wordings than shown, or questions past the ones looked through.
    more: words.length > groupQuestionLimit || beyond,
    few,
    wordsHidden: null,
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
