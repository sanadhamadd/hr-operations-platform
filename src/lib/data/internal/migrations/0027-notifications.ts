import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { ensureCollection, ensureIndexes } from "./helpers";
import type { Migration } from "./types";

/*
 * Notices and the notifier's bookkeeping:
 * - notifications: one per notice, insert-only. Its _id is a hash of what it is about and who it is
 *   for, so making it twice is refused. It holds ids and a kind only: the words come from a fixed
 *   table keyed by the kind, and no field could hold an answer, a reason or a name.
 * - notificationReads: one per notice read, insert-only. Unread means no read document.
 * - notifierState: where the notifier has got to in each outbox, its heartbeat, and the events it
 *   could not turn into notices (dead letters), which expire.
 * - retentionState: the newest event time the retention command has removed, per outbox.
 * - questionEvents: an outbox of answered question groups, naming the askers to tell; each event
 *   goes 90 days after it was written.
 */

const objectId = { bsonType: "objectId" };
const date = { bsonType: "date" };
const uuid = {
  bsonType: "string",
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z",
};
const sha256 = { bsonType: "string", pattern: "^[0-9a-f]{64}\\z" };

/** The outboxes the notifier follows. The suggestion outbox's collection comes later. */
export const notifierOutboxes = ["requestEvents", "questionEvents", "suggestionEvents"] as const;

export const requestNoticeKinds = [
  "request.waiting",
  "request.moved_to_hr",
  "request.approved",
  "request.rejected",
  "request.closed",
] as const;
export const suggestionNoticeKinds = ["suggestion.approved", "suggestion.rejected"] as const;
export const notificationKinds = [
  ...requestNoticeKinds,
  "question.answered",
  ...suggestionNoticeKinds,
] as const;

/** The most askers one question event names; a larger group writes several events. */
export const maxAskersPerEvent = 500;

/** Why a dead letter was written: a fixed word, never an error's message. */
export const deadLetterErrors = ["unreadable", "unknown_kind", "refused"] as const;

/** A notice's kind decides what its ref may name: a request, an FAQ or a suggestion, by its id. */
const noticeRef = (type: string, id: Document): Document => ({
  bsonType: "object",
  additionalProperties: false,
  required: ["type", "id"],
  properties: { type: { enum: [type] }, id },
});

export const notificationSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "recipientId", "kind", "ref", "createdAt", "expiresAt"],
  properties: {
    _id: sha256,
    recipientId: uuid,
    kind: { enum: [...notificationKinds] },
    ref: { bsonType: "object" },
    createdAt: date,
    /** The event's time plus 90 days, so a notice made late never outlives its event's period. */
    expiresAt: date,
  },
  oneOf: [
    {
      properties: { kind: { enum: [...requestNoticeKinds] }, ref: noticeRef("request", uuid) },
    },
    { properties: { kind: { enum: ["question.answered"] }, ref: noticeRef("faq", objectId) } },
    {
      properties: {
        kind: { enum: [...suggestionNoticeKinds] },
        ref: noticeRef("suggestion", uuid),
      },
    },
  ],
};

export const notificationReadSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "notificationId", "recipientId", "readAt", "expiresAt"],
  properties: {
    /** A hash of the notice and the reader, so nobody else's mark can stand in for theirs. */
    _id: sha256,
    notificationId: sha256,
    recipientId: uuid,
    readAt: date,
    /** Copied from the notice, so the mark leaves with it. */
    expiresAt: date,
  },
};

const outboxStateFields = [
  "resumeToken",
  "startAt",
  "passedAt",
  "maxEventAt",
  "checkedAt",
  "gapSeenAt",
];
const deadLetterFields = ["outbox", "kind", "error", "at", "redrivenAt", "expiresAt"];
/** None of `fields` is present. */
const without = (fields: string[]): Document => ({
  not: { anyOf: fields.map((field) => ({ required: [field] })) },
});

/**
 * A dead letter's id: the outbox, the event's id, and the recipient's hash, or "event" when the
 * event itself failed before it had recipients.
 */
const deadLetterId = `^dead:(${notifierOutboxes.join("|")}):[0-9a-f]{24}:([0-9a-f]{64}|event)\\z`;

export const notifierStateSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id"],
  properties: {
    _id: { bsonType: "string" },
    /** Null until the stream has delivered an event, and after the history it named is lost. */
    resumeToken: { bsonType: ["object", "null"] },
    /**
     * The cluster time noted before following or replaying; with no token, following starts here.
     * A replay moves passedAt to it only once it ends, so no token and a passedAt missing or
     * before it means a replay that did not finish.
     */
    startAt: date,
    /** The cluster time of the last event processed, never a clock's. */
    passedAt: date,
    maxEventAt: date,
    checkedAt: date,
    gapSeenAt: date,
    outbox: { enum: [...notifierOutboxes] },
    /**
     * The event's kind as a short word; left out when the event could not be read, or when its
     * kind does not fit this pattern, so such a dead letter can still be written.
     */
    kind: { bsonType: "string", pattern: "^[a-z_]{1,40}\\z" },
    error: { enum: [...deadLetterErrors] },
    at: date,
    redrivenAt: date,
    expiresAt: date,
  },
  oneOf: [
    {
      properties: { _id: { enum: [...notifierOutboxes] } },
      required: ["resumeToken", "checkedAt"],
      ...without(deadLetterFields),
    },
    {
      properties: { _id: { enum: ["heartbeat"] } },
      required: ["checkedAt"],
      ...without([...deadLetterFields, ...outboxStateFields.filter((f) => f !== "checkedAt")]),
    },
    {
      properties: { _id: { pattern: deadLetterId } },
      required: ["outbox", "error", "at", "expiresAt"],
      ...without(outboxStateFields),
    },
  ],
};

export const retentionStateSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "removedUpTo"],
  properties: {
    _id: { enum: [...notifierOutboxes] },
    /** The newest event time removed so far. */
    removedUpTo: date,
  },
};

export const questionEventSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "kind", "faqRef", "askers", "at"],
  properties: {
    _id: objectId,
    kind: { enum: ["group_answered"] },
    faqRef: objectId,
    /** Accounts to tell, already limited to askers whose words are kept and who can open the FAQ. */
    askers: {
      bsonType: "array",
      minItems: 1,
      maxItems: maxAskersPerEvent,
      uniqueItems: true,
      items: uuid,
    },
    at: date,
  },
};

/** How long a question event is kept. */
export const questionEventDays = 90;

/** A TTL index that deletes a document once the time in `field` has passed. */
const expiresOn = (field: string) => ({
  name: `${field}_ttl`,
  key: { [field]: 1 },
  expireAfterSeconds: 0,
});

export const notificationsMigration: Migration = {
  id: 27,
  name: "add notices, their read marks, the notifier's state and the question outbox",
  async up(db: Db) {
    await ensureCollection(db, collections.notifications, notificationSchema);
    await ensureCollection(db, collections.notificationReads, notificationReadSchema);
    await ensureCollection(db, collections.notifierState, notifierStateSchema);
    await ensureCollection(db, collections.retentionState, retentionStateSchema);
    await ensureCollection(db, collections.questionEvents, questionEventSchema);

    await ensureIndexes(db.collection(collections.notifications), [
      // A recipient's notices, newest first, and their unread count.
      { name: "recipientId_newest", key: { recipientId: 1, createdAt: -1 } },
      expiresOn("expiresAt"),
    ]);
    await ensureIndexes(db.collection(collections.notificationReads), [
      // A recipient's read marks, joined to their notices.
      { name: "recipientId_notificationId", key: { recipientId: 1, notificationId: 1 } },
      expiresOn("expiresAt"),
    ]);
    // Only dead letters have expiresAt, and a TTL index passes over documents without it.
    await ensureIndexes(db.collection(collections.notifierState), [expiresOn("expiresAt")]);
    // Question events go 90 days after they were written, whether or not a command runs.
    await ensureIndexes(db.collection(collections.questionEvents), [
      { name: "at_ttl", key: { at: 1 }, expireAfterSeconds: questionEventDays * 86_400 },
    ]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
