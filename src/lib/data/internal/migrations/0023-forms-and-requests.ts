import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { auditEventSchema } from "./0003-memberships-audit-and-guards";
import { audienceKinds, faqLimits } from "./0011-faqs";
import { ensureCollection, ensureIndexes } from "./helpers";
import type { Migration } from "./types";

/*
 * Forms and the requests made with them. A form's chain, audiences and fields live in versions
 * that are only ever inserted, so a request always names the exact version it was made with.
 *
 * A submitted request is kept in parts:
 * - an outline (requestRecords) that names no answers;
 * - its answers (requestAnswers) and decision notes (requestNotes), which carry an expiry date once
 *   the retention command sets one, and are then deleted by a TTL index;
 * - one decision per step (requestDecisions), made unique by request and step, so two outcomes for
 *   one step can never both be written;
 * - its current state (requests), kept in step with the decisions in the same transaction.
 * Drafts are a person's own until submitted, and expire 30 days after their last save.
 */

export const formLimits = {
  slug: { min: 2, max: 60 },
  title: 120,
  description: 1_000,
  fields: 20,
  label: 120,
  help: 300,
  text: 200,
  longText: 2_000,
  options: { min: 2, max: 20 },
  /** How far after and before today a date field's window may reach, in days. */
  daysAhead: 730,
  daysBefore: 366,
  note: 500,
  steps: 2,
} as const;

export const formStatuses = ["active", "retired"] as const;
export const fieldTypes = [
  "text",
  "longText",
  "date",
  "dateRange",
  "integer",
  "choice",
  "checkbox",
] as const;
export const stepKinds = ["manager", "hr"] as const;
/** The chains a form may have: the requester's manager and then HR, or HR alone. */
export const formChains = [["manager", "hr"], ["hr"]] as const;
export const requestStates = ["pending", "approved", "rejected", "withdrawn", "closed"] as const;
export const stepStates = [
  "waiting",
  "pending",
  "approved",
  "rejected",
  "skipped",
  "withdrawn",
  "closed",
] as const;
export const decisionOutcomes = ["approved", "rejected", "skipped", "withdrawn", "closed"] as const;
export const requestEventKinds = [
  "submitted",
  "step_decided",
  "approved",
  "rejected",
  "withdrawn",
  "closed",
] as const;

export const formSlugPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** A field's key, and so an answer's: a short camel-case name, never a path or an operator. */
export const fieldKeyPattern = /^[a-z][a-zA-Z0-9]{0,39}$/;

const objectId = { bsonType: "objectId" };
const date = { bsonType: "date" };
const nullValue = { bsonType: "null" };
const uuid = {
  bsonType: "string",
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z",
};
/** A UTC day, as answers hold dates: `YYYY-MM-DD`. */
const day = { bsonType: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}\\z" };
const sha256 = { bsonType: "string", pattern: "^[0-9a-f]{64}\\z" };
/** 128 random bits, made with the draft, so submitting it twice makes one request. */
const submitKey = { bsonType: "string", pattern: "^[0-9a-f]{32}\\z" };
const positiveInt = { bsonType: "int", minimum: 1 };
const stepIndex = { bsonType: "int", minimum: 0, maximum: formLimits.steps - 1 };
const text = (min: number, max: number) => ({ bsonType: "string", minLength: min, maxLength: max });
/** A pattern for the server, anchored at the very end of the string as the other validators are. */
const anchored = (pattern: RegExp) => `${pattern.source.slice(0, -1)}\\z`;

const chain: Document = {
  bsonType: "array",
  oneOf: formChains.map((kinds) => ({
    minItems: kinds.length,
    maxItems: kinds.length,
    items: kinds.map((kind) => ({ enum: [kind] })),
    additionalItems: false,
  })),
};

/**
 * Answers, as a draft or a submitted request holds them: one value per field key, each a string
 * (a day is one, written `YYYY-MM-DD`), a whole number, a yes or no, or a range of days. Which keys and values a form accepts is the
 * form validator's job; this is the outer shape, so nothing else can be stored.
 */
const values: Document = {
  bsonType: "object",
  maxProperties: formLimits.fields,
  additionalProperties: false,
  patternProperties: {
    [anchored(fieldKeyPattern)]: {
      oneOf: [
        text(0, formLimits.longText),
        { bsonType: "int" },
        { bsonType: "bool" },
        {
          bsonType: "object",
          additionalProperties: false,
          required: ["start", "end"],
          properties: { start: day, end: day },
        },
      ],
    },
  },
};

/** A field's outer shape; the rules for each type are the form validator's. */
const field: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["key", "label", "type", "required"],
  properties: {
    key: { bsonType: "string", pattern: anchored(fieldKeyPattern) },
    label: text(1, formLimits.label),
    help: text(1, formLimits.help),
    type: { enum: [...fieldTypes] },
    required: { bsonType: "bool" },
    maxLength: { bsonType: "int", minimum: 1, maximum: formLimits.longText },
    min: { bsonType: "int" },
    max: { bsonType: "int" },
    minDaysAhead: {
      bsonType: "int",
      minimum: -formLimits.daysBefore,
      maximum: formLimits.daysAhead,
    },
    maxDaysAhead: {
      bsonType: "int",
      minimum: -formLimits.daysBefore,
      maximum: formLimits.daysAhead,
    },
    maxSpanDays: { bsonType: "int", minimum: 1, maximum: formLimits.daysAhead },
    options: {
      bsonType: "array",
      minItems: formLimits.options.min,
      maxItems: formLimits.options.max,
      items: {
        bsonType: "object",
        additionalProperties: false,
        required: ["value", "label"],
        properties: {
          value: { bsonType: "string", pattern: anchored(fieldKeyPattern) },
          label: text(1, formLimits.label),
        },
      },
    },
  },
};

export const formSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "slug", "status", "current", "createdAt", "updatedAt"],
  properties: {
    _id: objectId,
    slug: {
      bsonType: "string",
      minLength: formLimits.slug.min,
      maxLength: formLimits.slug.max,
      pattern: anchored(formSlugPattern),
    },
    status: { enum: [...formStatuses] },
    current: {
      bsonType: "object",
      additionalProperties: false,
      required: ["versionId", "number"],
      properties: { versionId: objectId, number: positiveInt },
    },
    createdAt: date,
    updatedAt: date,
  },
};

export const formVersionSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "_id",
    "formId",
    "number",
    "title",
    "description",
    "audiences",
    "chain",
    "fields",
    "publishedAt",
  ],
  properties: {
    _id: objectId,
    formId: objectId,
    number: positiveInt,
    title: text(1, formLimits.title),
    description: text(0, formLimits.description),
    audiences: {
      bsonType: "array",
      minItems: 1,
      maxItems: faqLimits.audiences,
      uniqueItems: true,
      items: {
        oneOf: [{ enum: [...audienceKinds] }, { bsonType: "string", pattern: "^[0-9a-f]{24}\\z" }],
      },
    },
    chain,
    fields: { bsonType: "array", minItems: 1, maxItems: formLimits.fields, items: field },
    publishedAt: date,
  },
};

export const requestDraftSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "_id",
    "formId",
    "formVersionId",
    "ownerId",
    "values",
    "version",
    "submitKey",
    "updatedAt",
    "expiresAt",
  ],
  properties: {
    _id: uuid,
    formId: objectId,
    formVersionId: objectId,
    ownerId: uuid,
    values,
    version: positiveInt,
    submitKey,
    updatedAt: date,
    expiresAt: date,
  },
};

export const requestRecordSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "_id",
    "formId",
    "formVersionId",
    "formNumber",
    "requesterId",
    "requesterPersonId",
    "submittedAt",
  ],
  properties: {
    _id: uuid,
    formId: objectId,
    formVersionId: objectId,
    formNumber: positiveInt,
    requesterId: uuid,
    requesterPersonId: objectId,
    submittedAt: date,
  },
};

export const requestAnswersSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "values"],
  properties: { _id: uuid, values, expiresAt: date },
};

export const requestDecisionSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "_id",
    "requestId",
    "stepIndex",
    "stepKind",
    "outcome",
    "deciderId",
    "deciderPersonId",
    "sawVersion",
    "at",
  ],
  properties: {
    _id: objectId,
    requestId: uuid,
    stepIndex,
    stepKind: { enum: [...stepKinds] },
    outcome: { enum: [...decisionOutcomes] },
    deciderId: { oneOf: [uuid, nullValue] },
    deciderPersonId: { oneOf: [objectId, nullValue] },
    sawVersion: positiveInt,
    at: date,
  },
  // A person decides every step. The one exception is the manager step of someone with no manager
  // at all, skipped when the request is submitted, which names no decider.
  oneOf: [
    { properties: { deciderId: uuid, deciderPersonId: objectId } },
    {
      properties: {
        deciderId: nullValue,
        deciderPersonId: nullValue,
        outcome: { enum: ["skipped"] },
        stepIndex: { enum: [0] },
        stepKind: { enum: ["manager"] },
        sawVersion: { enum: [1] },
      },
    },
  ],
};

export const requestNoteSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "requestId", "note"],
  properties: { _id: objectId, requestId: uuid, note: text(1, formLimits.note), expiresAt: date },
};

export const requestSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "_id",
    "formId",
    "formVersionId",
    "chain",
    "requesterId",
    "requesterPersonId",
    "state",
    "step",
    "currentKind",
    "steps",
    "submitKey",
    "version",
    "submittedAt",
    "updatedAt",
  ],
  properties: {
    _id: uuid,
    formId: objectId,
    formVersionId: objectId,
    chain,
    requesterId: uuid,
    requesterPersonId: objectId,
    state: { enum: [...requestStates] },
    step: { oneOf: [stepIndex, nullValue] },
    currentKind: { oneOf: [{ enum: [...stepKinds] }, nullValue] },
    steps: {
      bsonType: "array",
      minItems: 1,
      maxItems: formLimits.steps,
      items: {
        bsonType: "object",
        additionalProperties: false,
        required: ["kind", "state"],
        properties: { kind: { enum: [...stepKinds] }, state: { enum: [...stepStates] } },
      },
    },
    submitKey,
    version: positiveInt,
    submittedAt: date,
    updatedAt: date,
    finalAt: date,
  },
  // A pending request is at a step and has not ended; an ended one is at no step and says when.
  oneOf: [
    {
      properties: {
        state: { enum: ["pending"] },
        step: stepIndex,
        currentKind: { enum: [...stepKinds] },
      },
      not: { required: ["finalAt"] },
    },
    {
      properties: {
        state: { enum: requestStates.filter((state) => state !== "pending") },
        step: nullValue,
        currentKind: nullValue,
      },
      required: ["finalAt"],
    },
  ],
};

export const dailyCountSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "count", "expiresAt"],
  properties: { _id: sha256, count: positiveInt, expiresAt: date },
};

/**
 * The request outbox's validator as this migration set it. A later change builds on the newest
 * version, requestEventSchemaWithOutcome in migration 28, never on this one, or it drops the outcome.
 */
export const requestEventSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "requestRef", "kind", "at"],
  properties: {
    _id: objectId,
    /** The request's id, named apart from the audit's requestId, which is the HTTP request's. */
    requestRef: uuid,
    kind: { enum: [...requestEventKinds] },
    stepKind: { enum: [...stepKinds] },
    at: date,
  },
};

/** The audit envelope, widened so an event can name a request or a form as its target. */
export function auditSchemaWithRequests(): Document {
  const schema = structuredClone(auditEventSchema);
  schema.properties.target.properties.type = {
    enum: ["person", "membership", "policy", "faq", "question_group", "request", "form"],
  };
  return schema;
}

/** A TTL index that deletes a document once the time in `field` has passed. */
const expiresOn = (field: string) => ({
  name: `${field}_ttl`,
  key: { [field]: 1 },
  expireAfterSeconds: 0,
});

export const formsAndRequestsMigration: Migration = {
  id: 23,
  name: "add forms, their versions, and requests with their drafts, parts and outbox",
  async up(db: Db) {
    await ensureCollection(db, collections.forms, formSchema);
    await ensureCollection(db, collections.formVersions, formVersionSchema);
    await ensureCollection(db, collections.requestDrafts, requestDraftSchema);
    await ensureCollection(db, collections.requestRecords, requestRecordSchema);
    await ensureCollection(db, collections.requestAnswers, requestAnswersSchema);
    await ensureCollection(db, collections.requestDecisions, requestDecisionSchema);
    await ensureCollection(db, collections.requestNotes, requestNoteSchema);
    await ensureCollection(db, collections.requests, requestSchema);
    await ensureCollection(db, collections.dailyCounts, dailyCountSchema);
    await ensureCollection(db, collections.requestEvents, requestEventSchema);
    await ensureCollection(db, collections.auditEvents, auditSchemaWithRequests());

    await ensureIndexes(db.collection(collections.forms), [
      { name: "slug_unique", key: { slug: 1 }, unique: true },
    ]);
    await ensureIndexes(db.collection(collections.formVersions), [
      { name: "formId_number", key: { formId: 1, number: 1 }, unique: true },
    ]);
    await ensureIndexes(db.collection(collections.requestDrafts), [
      // One draft per person and form.
      { name: "ownerId_formId", key: { ownerId: 1, formId: 1 }, unique: true },
      expiresOn("expiresAt"),
    ]);
    await ensureIndexes(db.collection(collections.requestAnswers), [expiresOn("expiresAt")]);
    await ensureIndexes(db.collection(collections.requestNotes), [
      { name: "requestId", key: { requestId: 1 } },
      expiresOn("expiresAt"),
    ]);
    await ensureIndexes(db.collection(collections.requestDecisions), [
      // One outcome per step of a request.
      { name: "requestId_stepIndex", key: { requestId: 1, stepIndex: 1 }, unique: true },
      // The requests a person has decided, newest first.
      { name: "deciderPersonId_at", key: { deciderPersonId: 1, at: -1 } },
    ]);
    await ensureIndexes(db.collection(collections.requests), [
      // Submitting the same draft twice finds the first request.
      { name: "requesterId_submitKey", key: { requesterId: 1, submitKey: 1 }, unique: true },
      // A person's own requests, newest first.
      { name: "requesterId_submittedAt", key: { requesterId: 1, submittedAt: -1 } },
      // A manager's queue: requests at the manager step from their reports, oldest first.
      {
        name: "currentKind_requesterPersonId_submittedAt",
        key: { currentKind: 1, requesterPersonId: 1, submittedAt: 1 },
      },
      // HR's queue, oldest first.
      { name: "currentKind_submittedAt", key: { currentKind: 1, submittedAt: 1 } },
      // How long pending requests have waited.
      { name: "state_submittedAt", key: { state: 1, submittedAt: 1 } },
      // A person's requests by person, for a leaver's retention.
      { name: "requesterPersonId_submittedAt", key: { requesterPersonId: 1, submittedAt: -1 } },
    ]);
    await ensureIndexes(db.collection(collections.dailyCounts), [expiresOn("expiresAt")]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
