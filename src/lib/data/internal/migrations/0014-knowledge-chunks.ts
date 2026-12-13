import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { faqLimits } from "./0011-faqs";
import { policyLimits } from "./0010-policies";
import { ensureCollection, ensureIndexes } from "./helpers";
import type { Migration } from "./types";

/*
 * The searchable chunks and the indexer's state. A chunk is built only from published policy text
 * and from FAQs members can read, and always from the source's current record, so the whole
 * collection can be dropped and rebuilt. Embeddings are optional: a chunk has none until a model
 * is configured, and loses its embedding whenever its text changes.
 */

export const chunkKinds = ["policy_section", "faq_answer", "faq_phrasing"] as const;

/** The key of an FAQ's answer chunk; sections and phrasings are keyed by 16 hex characters. */
export const answerKey = "answer";

/** The longest text a chunk holds: a section's heading and body, with the blank line between. */
export const chunkTextLimit = policyLimits.heading + policyLimits.body + 2;

/** The largest embedding stored, in dimensions. */
export const embeddingDimensionsLimit = 4_096;

const text = (max: number) => ({ bsonType: "string", minLength: 1, maxLength: max });

export const knowledgeChunkSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "_id",
    "kind",
    "sourceId",
    "key",
    "audiences",
    "sourceVersion",
    "text",
    "needsReview",
    "updatedAt",
  ],
  properties: {
    _id: { bsonType: "objectId" },
    kind: { enum: [...chunkKinds] },
    sourceId: { bsonType: "objectId" },
    key: { bsonType: "string", pattern: `^(${answerKey}|[0-9a-f]{16})\\z` },
    audiences: {
      bsonType: "array",
      minItems: 1,
      maxItems: faqLimits.audiences,
      items: { bsonType: "string", minLength: 1, maxLength: 24 },
    },
    sourceVersion: { bsonType: ["int", "long"], minimum: 1 },
    text: text(chunkTextLimit),
    heading: text(policyLimits.heading),
    needsReview: { bsonType: "bool" },
    embedding: {
      bsonType: "array",
      minItems: 1,
      maxItems: embeddingDimensionsLimit,
      items: { bsonType: "double" },
    },
    embeddingModel: text(200),
    updatedAt: { bsonType: "date" },
  },
  // An embedding is never stored without the model that made it, nor the reverse.
  dependencies: { embedding: ["embeddingModel"], embeddingModel: ["embedding"] },
};

/** The _id of the record holding the indexer's place in the content outbox. */
export const streamStateId = "contentEvents";

/**
 * The indexer's state: its place in the content outbox, and for each source the version its
 * chunks were last built from. Every rebuild writes its source's record, so two rebuilds of one
 * source always conflict and one retries, and an older read can never undo a newer one.
 */
export const indexerStateSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "updatedAt"],
  properties: {
    _id: { bsonType: "string", pattern: `^(${streamStateId}|(policy|faq):[0-9a-f]{24})\\z` },
    resumeToken: { bsonType: "object" },
    sourceVersion: { bsonType: ["int", "long"], minimum: 1 },
    updatedAt: { bsonType: "date" },
  },
  oneOf: [
    { properties: { _id: { enum: [streamStateId] } }, required: ["resumeToken"] },
    { properties: { _id: { not: { enum: [streamStateId] } } }, required: ["sourceVersion"] },
  ],
};

export const knowledgeChunksMigration: Migration = {
  id: 14,
  name: "add the searchable chunks and the indexer's state",
  async up(db: Db) {
    await ensureCollection(db, collections.knowledgeChunks, knowledgeChunkSchema);
    await ensureCollection(db, collections.indexerState, indexerStateSchema);
    await ensureIndexes(db.collection(collections.knowledgeChunks), [
      // One chunk per piece of a source; a rebuild upserts on it.
      { name: "kind_source_key_unique", key: { kind: 1, sourceId: 1, key: 1 }, unique: true },
      // A rebuild reads and removes a source's chunks.
      { name: "source", key: { sourceId: 1 } },
    ]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
