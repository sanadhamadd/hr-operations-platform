import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { auditSchemaWithRequests } from "./0023-forms-and-requests";
import { ensureCollection, ensureIndexes } from "./helpers";
import type { Migration } from "./types";

/*
 * FAQ suggestions and the access log:
 * - faqSuggestions: the outline of a suggestion, kept. Who suggested a change to which FAQ, at
 *   which version, and HR's decision. It holds no words.
 * - faqSuggestionTexts: the words (the reason, the offered wording and HR's note), removed by a TTL
 *   at the same time as the outline's expiresAt.
 * - faqSuggestionWithdrawals: one per suggestion its suggester withdrew, insert-only.
 * - suggestionCounts: the suggestion limit's own daily counter, so suggesting needs no write on the
 *   shared daily counts.
 * - suggestionEvents: an outbox of decided suggestions, naming the suggester to tell, so the
 *   notifier never reads a suggestion.
 * - accessEvents: one per opening of someone's record or private words, insert-only, with a random
 *   id and no content.
 */

const objectId = { bsonType: "objectId" };
const date = { bsonType: "date" };
const uuid = {
  bsonType: "string",
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z",
};
const sha256 = { bsonType: "string", pattern: "^[0-9a-f]{64}\\z" };
const text = (max: number) => ({ bsonType: "string", minLength: 1, maxLength: max });
const nullValue = { bsonType: "null" };

/** How long a suggestion stays open, and how long its words are kept. */
export const suggestionRetentionDays = 90;

export const suggestionLimits = { reason: 1_000, wording: 2_000, decisionNote: 1_000 } as const;

export const suggestionStates = ["pending", "approved", "rejected"] as const;
export const suggestionEventKinds = ["approved", "rejected"] as const;
export const accessSubjects = ["person", "request", "question_group", "suggestion"] as const;

const roles = ["employee", "manager", "hr"];

/** None of `fields` is present. */
const without = (fields: string[]): Document => ({
  not: { anyOf: fields.map((field) => ({ required: [field] })) },
});

export const faqSuggestionSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "_id",
    "faqId",
    "faqVersionNumber",
    "authUserId",
    "personId",
    "attempt",
    "state",
    "createdAt",
    "expiresAt",
  ],
  properties: {
    _id: uuid,
    faqId: objectId,
    /** The version the suggester saw; shown to HR, never checked. */
    faqVersionNumber: { bsonType: "int", minimum: 1 },
    authUserId: uuid,
    personId: objectId,
    /**
     * The person's highest attempt for this FAQ plus one, 0 for the first. A withdrawn or expired
     * outline stays pending, so the one-waiting rule is the service's, and this number only stops
     * two suggestions made at once both standing.
     */
    attempt: { bsonType: "int", minimum: 0 },
    state: { enum: [...suggestionStates] },
    createdAt: date,
    /** createdAt plus 90 days. Not a TTL: past it, a pending suggestion reads as expired. */
    expiresAt: date,
    decidedAt: date,
    decidedBy: {
      bsonType: "object",
      additionalProperties: false,
      required: ["personId", "authUserId"],
      properties: { personId: objectId, authUserId: uuid },
    },
    /** The FAQ version HR's edit made, when approved. */
    faqVersionAfter: { bsonType: "int", minimum: 1 },
  },
  // A pending suggestion has no decision; an approved one names the version it made; a rejected
  // one made none.
  oneOf: [
    {
      properties: { state: { enum: ["pending"] } },
      ...without(["decidedAt", "decidedBy", "faqVersionAfter"]),
    },
    {
      properties: { state: { enum: ["approved"] } },
      required: ["decidedAt", "decidedBy", "faqVersionAfter"],
    },
    {
      properties: { state: { enum: ["rejected"] } },
      required: ["decidedAt", "decidedBy"],
      ...without(["faqVersionAfter"]),
    },
  ],
};

export const faqSuggestionTextSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "reason", "wording", "decisionNote", "expiresAt"],
  properties: {
    /** The suggestion's id. */
    _id: uuid,
    reason: text(suggestionLimits.reason),
    wording: { oneOf: [text(suggestionLimits.wording), nullValue] },
    /** HR's reason for a rejection; null until then. */
    decisionNote: { oneOf: [text(suggestionLimits.decisionNote), nullValue] },
    /** The outline's expiresAt, so the words leave with no retention command. */
    expiresAt: date,
  },
};

/**
 * A suggestion's words never outlive the 90 days from sending: expiresAt may be no later than the
 * server's clock plus 90 days and a minute, at the insert and at every later update, such as HR's
 * note. The minute covers the service's clock running a little ahead of the server's.
 */
export const suggestionTextInsertExpr: Document = {
  $lte: ["$expiresAt", { $add: ["$$NOW", (suggestionRetentionDays * 86_400 + 60) * 1_000] }],
};

export const faqSuggestionWithdrawalSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "authUserId", "at"],
  properties: {
    /** The suggestion's id, so a suggestion is withdrawn once. */
    _id: uuid,
    authUserId: uuid,
    at: date,
  },
};

export const suggestionCountSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "count", "expiresAt"],
  properties: {
    /** A hash of the account and the UTC day. */
    _id: sha256,
    count: { bsonType: "int", minimum: 1 },
    expiresAt: date,
  },
};

export const suggestionEventSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "suggestionRef", "suggesterId", "kind", "at"],
  properties: {
    _id: objectId,
    suggestionRef: uuid,
    /** The account to tell, so the notifier needs no read of the suggestion. */
    suggesterId: uuid,
    kind: { enum: [...suggestionEventKinds] },
    at: date,
  },
};

/** What was opened decides what its ref is and whose it is: a group belongs to nobody. */
const opened = (what: string, ref: Document, subject: Document): Document => ({
  properties: { what: { enum: [what] }, ref, subjectPersonId: subject },
});

export const accessEventSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "at", "viewer", "subjectPersonId", "what", "ref", "requestId"],
  properties: {
    /** Random, so nobody can claim a future entry's id in advance. */
    _id: uuid,
    at: date,
    viewer: {
      bsonType: "object",
      additionalProperties: false,
      required: ["personId", "authUserId", "role"],
      properties: { personId: objectId, authUserId: uuid, role: { enum: roles } },
    },
    subjectPersonId: { oneOf: [objectId, nullValue] },
    what: { enum: [...accessSubjects] },
    ref: { oneOf: [objectId, uuid] },
    /** The HTTP request that opened it. */
    requestId: { bsonType: "string", minLength: 1, maxLength: 100 },
  },
  oneOf: [
    opened("person", objectId, objectId),
    opened("request", uuid, objectId),
    opened("question_group", uuid, nullValue),
    opened("suggestion", uuid, objectId),
  ],
};

/** The audit envelope, widened so an event can name an FAQ suggestion as its target. */
export function auditSchemaWithSuggestions(): Document {
  const schema = auditSchemaWithRequests();
  schema.properties.target.properties.type = {
    enum: [...schema.properties.target.properties.type.enum, "faq_suggestion"],
  };
  return schema;
}

/** A TTL index that deletes a document once the time in `field` has passed. */
const expiresOn = (field: string) => ({
  name: `${field}_ttl`,
  key: { [field]: 1 },
  expireAfterSeconds: 0,
});

export const suggestionsAndAccessEventsMigration: Migration = {
  id: 29,
  name: "add FAQ suggestions, their texts, withdrawals, counts and outbox, and the access log",
  async up(db: Db) {
    await ensureCollection(db, collections.faqSuggestions, faqSuggestionSchema);
    await ensureCollection(db, collections.faqSuggestionTexts, faqSuggestionTextSchema, {
      insertExpr: suggestionTextInsertExpr,
    });
    await ensureCollection(db, collections.faqSuggestionWithdrawals, faqSuggestionWithdrawalSchema);
    await ensureCollection(db, collections.suggestionCounts, suggestionCountSchema);
    await ensureCollection(db, collections.suggestionEvents, suggestionEventSchema);
    await ensureCollection(db, collections.accessEvents, accessEventSchema);
    await ensureCollection(db, collections.auditEvents, auditSchemaWithSuggestions());

    await ensureIndexes(db.collection(collections.faqSuggestions), [
      // One outline per attempt, so of two suggestions made at once only one stands.
      {
        name: "authUserId_faqId_attempt_unique",
        key: { authUserId: 1, faqId: 1, attempt: 1 },
        unique: true,
      },
      // HR's queue: waiting and unexpired, soonest to expire first, which is oldest first. It is
      // read in batches, resuming after the last (expiresAt, _id) pair, since two outlines can
      // share an expiresAt.
      { name: "state_expiresAt_id", key: { state: 1, expiresAt: 1, _id: 1 } },
      // A suggester's own suggestions, newest first.
      { name: "authUserId_newest", key: { authUserId: 1, createdAt: -1 } },
    ]);
    await ensureIndexes(db.collection(collections.faqSuggestionTexts), [expiresOn("expiresAt")]);
    await ensureIndexes(db.collection(collections.suggestionCounts), [expiresOn("expiresAt")]);
    // The retention command removes suggestion events by their time.
    await ensureIndexes(db.collection(collections.suggestionEvents), [
      { name: "at", key: { at: 1 } },
    ]);
    // A person's record: who opened it, newest first; and what one viewer opened. No expiry.
    await ensureIndexes(db.collection(collections.accessEvents), [
      { name: "subjectPersonId_newest", key: { subjectPersonId: 1, at: -1 } },
      { name: "viewerPersonId_newest", key: { "viewer.personId": 1, at: -1 } },
    ]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
