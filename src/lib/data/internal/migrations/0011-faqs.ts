import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { auditEventSchema } from "./0003-memberships-audit-and-guards";
import { contentEventKinds, contentEventSchema } from "./0010-policies";
import { ensureCollection, ensureIndexes } from "./helpers";
import type { Migration } from "./types";

/*
 * FAQs and their versions. Every change inserts one snapshot into faqVersions, which no role may
 * update or remove, so history is never rewritten: a restore is a new version. The FAQ document
 * holds the current fields and names its newest snapshot.
 */

/** The limits on an FAQ, shared by the validator and the writer's own checks. */
export const faqLimits = {
  question: 300,
  answer: 5_000,
  audiences: 50,
  phrasings: 50,
  phrasing: 300,
  linkedSections: 20,
  reason: 500,
} as const;

/** The audiences that are not departments; a department audience is its id. */
export const audienceKinds = ["all", "managers", "hr"] as const;
export const faqStatuses = ["active", "needs_review", "merged"] as const;
/** How a version came about. merge and split are written by the merge and split operations. */
export const faqVersionKinds = ["create", "edit", "restore", "merge", "split"] as const;

const uuid = {
  bsonType: "string",
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z",
};
const text = (max: number) => ({ bsonType: "string", minLength: 1, maxLength: max });

/** The fields a snapshot copies, so a restore can bring every one of them back. */
const contentFields: Record<string, Document> = {
  question: text(faqLimits.question),
  answer: text(faqLimits.answer),
  audiences: {
    bsonType: "array",
    minItems: 1,
    maxItems: faqLimits.audiences,
    uniqueItems: true,
    items: {
      oneOf: [{ enum: [...audienceKinds] }, { bsonType: "string", pattern: "^[0-9a-f]{24}\\z" }],
    },
  },
  phrasings: {
    bsonType: "array",
    maxItems: faqLimits.phrasings,
    items: {
      bsonType: "object",
      additionalProperties: false,
      required: ["text", "addedBy", "addedAt"],
      properties: {
        text: text(faqLimits.phrasing),
        addedBy: uuid,
        addedAt: { bsonType: "date" },
      },
    },
  },
  linkedSections: {
    bsonType: "array",
    maxItems: faqLimits.linkedSections,
    items: {
      bsonType: "object",
      additionalProperties: false,
      required: ["policyId", "sectionId"],
      properties: {
        policyId: { bsonType: "objectId" },
        sectionId: { bsonType: "string", pattern: "^[0-9a-f]{16}\\z" },
      },
    },
  },
};

export const faqSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "_id",
    ...Object.keys(contentFields),
    "status",
    "current",
    "createdBy",
    "createdAt",
    "updatedAt",
    "version",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    ...contentFields,
    status: { enum: [...faqStatuses] },
    mergedInto: { bsonType: "objectId" },
    current: {
      bsonType: "object",
      additionalProperties: false,
      required: ["versionId", "number"],
      properties: {
        versionId: { bsonType: "objectId" },
        number: { bsonType: "int", minimum: 1 },
      },
    },
    createdBy: uuid,
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
    version: { bsonType: "int", minimum: 1 },
  },
  // A merged FAQ names the FAQ it was merged into; no other FAQ names one.
  oneOf: [
    { properties: { status: { enum: ["merged"] } }, required: ["mergedInto"] },
    {
      properties: { status: { enum: ["active", "needs_review"] } },
      not: { required: ["mergedInto"] },
    },
  ],
};

export const faqVersionSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "faqId", "number", "snapshot", "changedBy", "reason", "kind", "at"],
  properties: {
    _id: { bsonType: "objectId" },
    faqId: { bsonType: "objectId" },
    number: { bsonType: "int", minimum: 1 },
    snapshot: {
      bsonType: "object",
      additionalProperties: false,
      required: Object.keys(contentFields),
      properties: contentFields,
    },
    changedBy: uuid,
    reason: text(faqLimits.reason),
    kind: { enum: [...faqVersionKinds] },
    at: { bsonType: "date" },
  },
};

export const faqContentEventKinds = ["faq.created", "faq.edited", "faq.restored"] as const;

/** The outbox, widened to FAQ changes. */
function contentEventSchemaWithFaqs(): Document {
  const schema = structuredClone(contentEventSchema);
  schema.properties.kind = { enum: [...contentEventKinds, ...faqContentEventKinds] };
  return schema;
}

/** The audit envelope, widened so an event can name an FAQ as its target. */
function auditSchemaWithFaqs(): Document {
  const schema = structuredClone(auditEventSchema);
  schema.properties.target.properties.type = { enum: ["person", "membership", "policy", "faq"] };
  return schema;
}

export const faqsMigration: Migration = {
  id: 11,
  name: "add FAQs and their versions",
  async up(db: Db) {
    await ensureCollection(db, collections.faqs, faqSchema);
    await ensureCollection(db, collections.faqVersions, faqVersionSchema);
    await ensureCollection(db, collections.contentEvents, contentEventSchemaWithFaqs());
    await ensureCollection(db, collections.auditEvents, auditSchemaWithFaqs());
    // Readers list the FAQs of a status for their audiences.
    await ensureIndexes(db.collection(collections.faqs), [
      { name: "status_audiences", key: { status: 1, audiences: 1 } },
    ]);
    await ensureIndexes(db.collection(collections.faqVersions), [
      { name: "faq_number_unique", key: { faqId: 1, number: -1 }, unique: true },
    ]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
