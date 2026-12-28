import "server-only";

import type { Document, ObjectId } from "mongodb";

import type { Answers, Field } from "@/lib/forms/fields";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { readTimeLimitMs } from "./read-limits";

/*
 * A member's own requests. Every read here is scoped to the viewer's account in the query itself,
 * so another person's request is never read from the database, and an id that is not a UUID is
 * never read at all: both answer exactly as a missing request.
 *
 * The requester sees who a step waits on as "manager" or "hr", never a name or an id, and the
 * reason given with each decision. The submit key, decider ids and the version history stay out.
 * Requests decided by or waiting on the viewer, and the queues, are read in request-queues.ts.
 */

export type RequestState = "pending" | "approved" | "rejected" | "withdrawn" | "closed";
export type StepKind = "manager" | "hr";
export type StepState =
  "waiting" | "pending" | "approved" | "rejected" | "skipped" | "withdrawn" | "closed";

/** One of the viewer's requests, as My requests lists it. */
export type MyRequestListing = {
  id: string;
  formTitle: string;
  state: RequestState;
  /** Who the request waits on while pending: the requester's manager or HR. */
  waitingOn: StepKind | null;
  submittedAt: Date;
  finalAt: Date | null;
};

/** A page of the viewer's requests, newest first, and where the next page starts. */
export type MyRequestPage = { requests: MyRequestListing[]; next: string | null };

/** How a step ended, as the requester sees it: no decider, only the kind of step. */
export type MyDecision = {
  stepIndex: number;
  stepKind: StepKind;
  outcome: "approved" | "rejected" | "skipped" | "withdrawn" | "closed";
  at: Date;
  /** The reason or note given with it, or null when none was given or it has been removed. */
  note: string | null;
};

/** One of the viewer's requests, opened. */
export type MyRequest = MyRequestListing & {
  /** Sent with a withdraw, so a stale page is refused. */
  version: number;
  form: { slug: string; number: number };
  steps: { kind: StepKind; state: StepState }[];
  /** The fields of the version the request was made with, to label its answers. */
  fields: Field[];
  /** The answers, or null once the retention period has removed them. */
  answers: Answers | null;
  decisions: MyDecision[];
};

/** Requests on one page of My requests. */
export const myRequestsPageSize = 50;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A page cursor: the last request's submit time in milliseconds and its id. */
const cursorPattern = /^(\d{1,15})\.([0-9a-f-]{36})$/;

const db = () => getDatabase();
const listingFields = {
  formVersionId: 1,
  state: 1,
  currentKind: 1,
  submittedAt: 1,
  finalAt: 1,
};

/** The page after this cursor, or null for a malformed one, which starts at the first page. */
function afterCursor(cursor: unknown): Document | null {
  if (typeof cursor !== "string") return null;
  const match = cursorPattern.exec(cursor);
  if (!match || !uuidPattern.test(match[2] ?? "")) return null;
  const at = new Date(Number(match[1]));
  return {
    $or: [{ submittedAt: { $lt: at } }, { submittedAt: at, _id: { $lt: match[2] } }],
  };
}

/** The titles of these form versions, by version id. */
async function titlesOf(versionIds: ObjectId[]): Promise<Map<string, Document>> {
  if (versionIds.length === 0) return new Map();
  const rows = await readAccessData(() =>
    db()
      .collection(collections.formVersions)
      .find(
        { _id: { $in: versionIds } },
        { projection: { title: 1, number: 1, formId: 1 }, maxTimeMS: readTimeLimitMs },
      )
      .toArray(),
  );
  return new Map(rows.map((row) => [String(row._id), row]));
}

const listingOf = (row: Document, title: string): MyRequestListing => ({
  id: String(row._id),
  formTitle: title,
  state: row.state as RequestState,
  waitingOn: row.state === "pending" ? (row.currentKind as StepKind) : null,
  submittedAt: row.submittedAt as Date,
  finalAt: row.finalAt instanceof Date ? row.finalAt : null,
});

/** The viewer's own requests, newest first, one page at a time. */
export async function listMyRequests(caps: Capabilities, cursor?: unknown): Promise<MyRequestPage> {
  assertCapabilities(caps);
  const after = afterCursor(cursor);
  const rows = await readAccessData(() =>
    db()
      .collection(collections.requests)
      .find(
        { requesterId: caps.authUserId, ...(after ?? {}) },
        {
          projection: listingFields,
          sort: { submittedAt: -1, _id: -1 },
          hint: "requesterId_submittedAt",
          // One more than a page tells whether there is a next page.
          limit: myRequestsPageSize + 1,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  const page = rows.slice(0, myRequestsPageSize);
  const titles = await titlesOf(page.map((row) => row.formVersionId as ObjectId));
  const last = page.at(-1);
  return {
    requests: page.map((row) =>
      listingOf(row, String(titles.get(String(row.formVersionId))?.title ?? "")),
    ),
    next:
      rows.length > myRequestsPageSize && last
        ? `${(last.submittedAt as Date).getTime()}.${String(last._id)}`
        : null,
  };
}

/**
 * The viewer's own request with this id, with its answers and decisions; null for an id that is
 * not a UUID, a missing request and another person's alike.
 */
export async function getMyRequest(caps: Capabilities, id: unknown): Promise<MyRequest | null> {
  assertCapabilities(caps);
  if (typeof id !== "string" || !uuidPattern.test(id)) return null;
  const row = await readAccessData(() =>
    db()
      .collection(collections.requests)
      .findOne(
        { _id: id as never, requesterId: caps.authUserId },
        { projection: { ...listingFields, steps: 1, version: 1 }, maxTimeMS: readTimeLimitMs },
      ),
  );
  if (!row) return null;
  const [version, answers, decisions, notes] = await Promise.all([
    readAccessData(() =>
      db()
        .collection(collections.formVersions)
        .findOne(
          { _id: row.formVersionId },
          {
            projection: { title: 1, number: 1, formId: 1, fields: 1 },
            maxTimeMS: readTimeLimitMs,
          },
        ),
    ),
    readAccessData(() =>
      db()
        .collection(collections.requestAnswers)
        .findOne({ _id: id as never }, { projection: { values: 1 }, maxTimeMS: readTimeLimitMs }),
    ),
    readAccessData(() =>
      db()
        .collection(collections.requestDecisions)
        .find(
          { requestId: id },
          {
            projection: { stepIndex: 1, stepKind: 1, outcome: 1, at: 1 },
            sort: { stepIndex: 1 },
            hint: "requestId_stepIndex",
            limit: 2,
            maxTimeMS: readTimeLimitMs,
          },
        )
        .toArray(),
    ),
    readAccessData(() =>
      db()
        .collection(collections.requestNotes)
        .find(
          { requestId: id },
          { projection: { note: 1 }, hint: "requestId", limit: 2, maxTimeMS: readTimeLimitMs },
        )
        .toArray(),
    ),
  ]);
  const form = version
    ? await readAccessData(() =>
        db()
          .collection(collections.forms)
          .findOne(
            { _id: version.formId },
            { projection: { slug: 1 }, maxTimeMS: readTimeLimitMs },
          ),
      )
    : null;
  const noteOf = new Map(notes.map((note) => [String(note._id), String(note.note)]));
  return {
    ...listingOf(row, String(version?.title ?? "")),
    version: Number(row.version),
    form: { slug: String(form?.slug ?? ""), number: Number(version?.number ?? 0) },
    steps: (row.steps as { kind: StepKind; state: StepState }[]).map(({ kind, state }) => ({
      kind,
      state,
    })),
    fields: (version?.fields ?? []) as Field[],
    answers: answers ? (answers.values as Answers) : null,
    decisions: decisions.map((decision) => ({
      stepIndex: Number(decision.stepIndex),
      stepKind: decision.stepKind as StepKind,
      outcome: decision.outcome as MyDecision["outcome"],
      at: decision.at as Date,
      note: noteOf.get(String(decision._id)) ?? null,
    })),
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
