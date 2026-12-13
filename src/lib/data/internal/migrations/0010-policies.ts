import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { auditEventSchema } from "./0003-memberships-audit-and-guards";
import { ensureCollection, ensureIndexes } from "./helpers";
import type { Migration } from "./types";

/*
 * Policies and their versions. A published version is a snapshot inserted once into
 * policyVersions, which no role may update or remove, so published text can never change. The
 * policy document points at its one published version and holds the one draft, so "one published
 * version per policy" and "at most one draft" hold by construction.
 */

/** The limits on a policy's text, shared by the validator and the writer's own checks. */
export const policyLimits = {
  slug: { min: 3, max: 80 },
  title: 200,
  sections: 100,
  heading: 200,
  body: 20_000,
  changeNote: 500,
} as const;

/** A section id: generated once, and copied unchanged into every later version of the policy. */
export const sectionIdPattern = /^[0-9a-f]{16}$/;
export const slugPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const uuid = {
  bsonType: "string",
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z",
};
const text = (max: number) => ({ bsonType: "string", minLength: 1, maxLength: max });

const sections: Document = {
  bsonType: "array",
  maxItems: policyLimits.sections,
  items: {
    bsonType: "object",
    additionalProperties: false,
    required: ["sectionId", "heading", "body"],
    properties: {
      sectionId: { bsonType: "string", pattern: "^[0-9a-f]{16}\\z" },
      heading: text(policyLimits.heading),
      body: text(policyLimits.body),
    },
  },
};

export const policySchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "slug", "title", "createdBy", "createdAt", "updatedAt", "version"],
  properties: {
    _id: { bsonType: "objectId" },
    slug: {
      bsonType: "string",
      minLength: policyLimits.slug.min,
      maxLength: policyLimits.slug.max,
      pattern: "^[a-z0-9]+(-[a-z0-9]+)*\\z",
    },
    title: text(policyLimits.title),
    published: {
      bsonType: "object",
      additionalProperties: false,
      required: ["versionId", "number", "publishedAt"],
      properties: {
        versionId: { bsonType: "objectId" },
        number: { bsonType: "int", minimum: 1 },
        publishedAt: { bsonType: "date" },
      },
    },
    draft: {
      bsonType: "object",
      additionalProperties: false,
      required: ["title", "sections", "updatedBy", "updatedAt"],
      properties: {
        title: text(policyLimits.title),
        sections,
        updatedBy: uuid,
        updatedAt: { bsonType: "date" },
      },
    },
    createdBy: uuid,
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
    version: { bsonType: "int", minimum: 1 },
  },
};

export const policyVersionSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "_id",
    "policyId",
    "number",
    "title",
    "sections",
    "changeNote",
    "publishedBy",
    "publishedAt",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    policyId: { bsonType: "objectId" },
    number: { bsonType: "int", minimum: 1 },
    title: text(policyLimits.title),
    sections: { ...sections, minItems: 1 },
    changeNote: text(policyLimits.changeNote),
    publishedBy: uuid,
    publishedAt: { bsonType: "date" },
  },
};

export const contentEventKinds = [
  "policy.created",
  "policy.draft_saved",
  "policy.published",
  "policy.draft_discarded",
] as const;

export const contentEventSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "kind", "sourceId", "at"],
  properties: {
    _id: { bsonType: "objectId" },
    kind: { enum: [...contentEventKinds] },
    sourceId: { bsonType: "objectId" },
    versionId: { bsonType: "objectId" },
    at: { bsonType: "date" },
  },
};

/** The audit envelope, widened so an event can name a policy as its target. */
function auditSchemaWithPolicies(): Document {
  const schema = structuredClone(auditEventSchema);
  schema.properties.target.properties.type = { enum: ["person", "membership", "policy"] };
  return schema;
}

export const policiesMigration: Migration = {
  id: 10,
  name: "add policies, their versions and the content outbox",
  async up(db: Db) {
    await ensureCollection(db, collections.policies, policySchema);
    await ensureCollection(db, collections.policyVersions, policyVersionSchema);
    await ensureCollection(db, collections.contentEvents, contentEventSchema);
    await ensureCollection(db, collections.auditEvents, auditSchemaWithPolicies());
    await ensureIndexes(db.collection(collections.policies), [
      { name: "slug_unique", key: { slug: 1 }, unique: true },
    ]);
    // One snapshot per number, and the newest first for a policy's history.
    await ensureIndexes(db.collection(collections.policyVersions), [
      { name: "policy_number_unique", key: { policyId: 1, number: -1 }, unique: true },
    ]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
