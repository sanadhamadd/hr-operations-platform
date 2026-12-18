import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { faqLimits } from "./0011-faqs";
import { questionSchema } from "./0017-questions";
import { ensureCollection } from "./helpers";
import type { Migration } from "./types";

/*
 * Answer records. An answered question may keep what its answer cited: the FAQ at the version it
 * was read at, first, then each policy section by the published version it was quoted from. It may
 * also keep whether the asker found the answer helpful, with the UTC day they said so. None of it
 * is text, a score or an asker, so a question stays anonymous once its words expire. Existing
 * questions hold none of these fields and stay valid.
 */

/** One FAQ and at most one citation per section the FAQ may link. */
export const answerRecordLimits = { citations: 1 + faqLimits.linkedSections } as const;

const objectId = { bsonType: "objectId" };

const faqCitation: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["kind", "faqId", "version"],
  properties: {
    kind: { enum: ["faq"] },
    faqId: objectId,
    version: { bsonType: "int", minimum: 1 },
  },
};

const sectionCitation: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["kind", "policyId", "versionId", "sectionId"],
  properties: {
    kind: { enum: ["policy_section"] },
    policyId: objectId,
    versionId: objectId,
    sectionId: { bsonType: "string", pattern: "^[0-9a-f]{16}\\z" },
  },
};

/** The question validator with its answer record; only an answered question may hold one. */
export function questionSchemaWithAnswerRecord(): Document {
  const schema = structuredClone(questionSchema);
  schema.properties.citations = {
    bsonType: "array",
    minItems: 1,
    maxItems: answerRecordLimits.citations,
    uniqueItems: true,
    // The FAQ's citation first, and only there; every later one is a section.
    items: [faqCitation],
    additionalItems: sectionCitation,
  };
  schema.properties.helpful = { bsonType: "bool" };
  /** The UTC day the asker said whether the answer helped. */
  schema.properties.helpfulOn = { bsonType: "date" };
  schema.dependencies = { helpful: ["helpfulOn"], helpfulOn: ["helpful"] };
  schema.anyOf = [
    { properties: { outcome: { enum: ["answered"] } } },
    { not: { anyOf: [{ required: ["citations"] }, { required: ["helpful"] }] } },
  ];
  return schema;
}

export const answerRecordsMigration: Migration = {
  id: 20,
  name: "let an answered question keep its citations and whether it helped",
  async up(db: Db) {
    await ensureCollection(db, collections.questions, questionSchemaWithAnswerRecord());
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
