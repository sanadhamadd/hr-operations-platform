import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { auditEventSchema } from "./0003-memberships-audit-and-guards";
import { ensureCollection, ensureIndexes } from "./helpers";
import type { Migration } from "./types";

/*
 * Questions asked, kept so HR can see what people ask that no FAQ answers. A question's words and
 * its asker live apart from it, in questionTexts, which a TTL index deletes 90 days after the ask;
 * what stays is anonymous: a random id, the UTC day, the outcome, the FAQ and the group. Groups
 * hold a count and no text, and every time they keep is a day, so nothing left after 90 days can
 * date an ask to the second or join it to a log that names a person.
 */

/** How long a question's words and asker are kept. */
export const questionTextRetentionDays = 90;

export const questionLimits = { textMin: 3, text: 300, candidates: 3 } as const;

export const questionOutcomes = ["answered", "possible", "not_answered", "sent_to_hr"] as const;
export const questionGroupStates = ["open", "resolved"] as const;

const uuid = {
  bsonType: "string",
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z",
};
const sha256 = { bsonType: "string", pattern: "^[0-9a-f]{64}\\z" };
const date = { bsonType: "date" };

export const questionSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "askedOn", "outcome"],
  properties: {
    _id: uuid,
    askedOn: date,
    outcome: { enum: [...questionOutcomes] },
    /** The FAQ that answered it: the matcher's, or the candidate the asker chose. */
    faqId: { bsonType: "objectId" },
    /** The FAQs a possible match offered, best first. */
    candidateIds: {
      bsonType: "array",
      minItems: 1,
      maxItems: questionLimits.candidates,
      uniqueItems: true,
      items: { bsonType: "objectId" },
    },
    groupId: uuid,
  },
};

export const questionTextSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "askedBy", "text", "askedOn", "expiresAt"],
  properties: {
    _id: uuid,
    askedBy: uuid,
    text: { bsonType: "string", minLength: questionLimits.textMin, maxLength: questionLimits.text },
    askedOn: date,
    expiresAt: date,
  },
};

export const questionGroupSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "state", "count", "representativeId", "createdOn", "updatedOn"],
  properties: {
    _id: uuid,
    state: { enum: [...questionGroupStates] },
    count: { bsonType: "int", minimum: 1 },
    representativeId: uuid,
    createdOn: date,
    updatedOn: date,
    resolvedAt: date,
    resolvedBy: uuid,
  },
  // A resolved group says when and by whom; an open one says neither.
  oneOf: [
    { properties: { state: { enum: ["resolved"] } }, required: ["resolvedAt", "resolvedBy"] },
    {
      properties: { state: { enum: ["open"] } },
      not: { anyOf: [{ required: ["resolvedAt"] }, { required: ["resolvedBy"] }] },
    },
  ],
};

export const openKeySchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "groupId", "expiresAt"],
  properties: { _id: sha256, groupId: uuid, expiresAt: date },
};

export const dailyAskSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "count", "expiresAt"],
  properties: { _id: sha256, count: { bsonType: "int", minimum: 1 }, expiresAt: date },
};

/** The audit envelope, widened so an event can name a question group as its target. */
function auditSchemaWithQuestionGroups(): Document {
  const schema = structuredClone(auditEventSchema);
  schema.properties.target.properties.type = {
    enum: ["person", "membership", "policy", "faq", "question_group"],
  };
  return schema;
}

/** A TTL index that deletes a document once the time in `field` has passed. */
const expiresOn = (field: string) => ({
  name: `${field}_ttl`,
  key: { [field]: 1 },
  expireAfterSeconds: 0,
});

export const questionsMigration: Migration = {
  id: 17,
  name: "add questions, their texts, groups, open keys and daily counts",
  async up(db: Db) {
    await ensureCollection(db, collections.questions, questionSchema);
    await ensureCollection(db, collections.questionTexts, questionTextSchema);
    await ensureCollection(db, collections.questionGroups, questionGroupSchema);
    await ensureCollection(db, collections.openKeys, openKeySchema);
    await ensureCollection(db, collections.dailyAsks, dailyAskSchema);
    await ensureCollection(db, collections.auditEvents, auditSchemaWithQuestionGroups());

    // A group's members, for the representative that replaces an expired one.
    await ensureIndexes(db.collection(collections.questions), [
      { name: "groupId", key: { groupId: 1 } },
    ]);
    await ensureIndexes(db.collection(collections.questionTexts), [
      expiresOn("expiresAt"),
      // An asker's own questions, newest first.
      { name: "askedBy_expiresAt", key: { askedBy: 1, expiresAt: -1 } },
      { name: "askedBy_askedOn", key: { askedBy: 1, askedOn: 1 } },
    ]);
    await ensureIndexes(db.collection(collections.questionGroups), [
      { name: "state_updatedOn", key: { state: 1, updatedOn: -1 } },
    ]);
    await ensureIndexes(db.collection(collections.openKeys), [expiresOn("expiresAt")]);
    await ensureIndexes(db.collection(collections.dailyAsks), [expiresOn("expiresAt")]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
