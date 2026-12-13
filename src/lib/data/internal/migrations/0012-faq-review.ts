import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { contentEventKinds, contentEventSchema } from "./0010-policies";
import { faqContentEventKinds, faqSchema } from "./0011-faqs";
import { ensureCollection, ensureIndexes } from "./helpers";
import type { Migration } from "./types";

/*
 * FAQ review. Publishing a policy marks the FAQs linked to a section it changed or removed as
 * needs_review, and records which sections those were, so HR can check each FAQ against the new
 * text. The record goes when the FAQ is confirmed or edited. Existing FAQs need no change: none
 * holds a review yet.
 */

export const faqReviewContentEventKinds = ["faq.flagged", "faq.reviewed"] as const;

const review: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["staleSections", "policyVersionId", "flaggedAt"],
  properties: {
    staleSections: {
      bsonType: "array",
      minItems: 1,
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
    /** The published version that flagged it most recently. */
    policyVersionId: { bsonType: "objectId" },
    flaggedAt: { bsonType: "date" },
  },
};

/** The FAQ validator with the review record, held only while the FAQ needs review. */
export function faqSchemaWithReview(): Document {
  const schema = structuredClone(faqSchema);
  schema.properties.review = review;
  schema.oneOf = [
    {
      properties: { status: { enum: ["merged"] } },
      required: ["mergedInto"],
      not: { required: ["review"] },
    },
    {
      properties: { status: { enum: ["needs_review"] } },
      not: { required: ["mergedInto"] },
    },
    {
      properties: { status: { enum: ["active"] } },
      not: { anyOf: [{ required: ["mergedInto"] }, { required: ["review"] }] },
    },
  ];
  return schema;
}

function contentEventSchemaWithReview(): Document {
  const schema = structuredClone(contentEventSchema);
  schema.properties.kind = {
    enum: [...contentEventKinds, ...faqContentEventKinds, ...faqReviewContentEventKinds],
  };
  return schema;
}

export const faqReviewMigration: Migration = {
  id: 12,
  name: "add FAQ review after a policy changes",
  async up(db: Db) {
    await ensureCollection(db, collections.faqs, faqSchemaWithReview());
    await ensureCollection(db, collections.contentEvents, contentEventSchemaWithReview());
    // Publishing finds the FAQs linked to a policy's changed sections.
    await ensureIndexes(db.collection(collections.faqs), [
      {
        name: "linked_sections",
        key: { "linkedSections.policyId": 1, "linkedSections.sectionId": 1 },
      },
    ]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
