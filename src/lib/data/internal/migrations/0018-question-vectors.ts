import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { localModel } from "../embeddings";
import { vectorDefinitionCovers } from "./0016-chunk-vector-index";
import { ensureCollection, ensureIndexes } from "./helpers";
import type { Migration } from "./types";

/*
 * The vectors that group questions by meaning. Each lives in its own document, apart from the
 * question's words: the application may read the words (an asker's own), and a vector search needs
 * only read access, so a vector beside the words would be searchable by the application. Here only
 * the question service can read them.
 *
 * A vector's document carries its words' expiry and its own TTL index, so it is deleted when they
 * are and no vector outlives the words it was made from. It is inserted once and never changed.
 */

export const questionVectorIndexName = "question_vector";

/** How long a migration waits for a dropped vector index to go before making it again. */
const dropWaitMs = 120_000;

export const questionVectorSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "embedding", "embeddingModel", "expiresAt"],
  properties: {
    /** The question's id, as in questions and questionTexts. */
    _id: {
      bsonType: "string",
      pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z",
    },
    embedding: {
      bsonType: "array",
      minItems: localModel.dimensions,
      maxItems: localModel.dimensions,
      items: { bsonType: "double" },
    },
    embeddingModel: { bsonType: "string", minLength: 1, maxLength: 200 },
    /** The same moment as its words' expiry. */
    expiresAt: { bsonType: "date" },
  },
};

export const questionVectorIndexDefinition: Document = {
  fields: [
    {
      type: "vector",
      path: "embedding",
      numDimensions: localModel.dimensions,
      similarity: "cosine",
    },
    { type: "filter", path: "embeddingModel" },
    { type: "filter", path: "expiresAt" },
  ],
};

export const questionVectorsMigration: Migration = {
  id: 18,
  name: "add question vectors, deleted with their words, and their vector index",
  async up(db: Db) {
    await ensureCollection(db, collections.questionVectors, questionVectorSchema);
    await ensureIndexes(db.collection(collections.questionVectors), [
      { name: "expiresAt_ttl", key: { expiresAt: 1 }, expireAfterSeconds: 0 },
    ]);

    const vectors = db.collection(collections.questionVectors);
    const create = () =>
      vectors.createSearchIndex({
        name: questionVectorIndexName,
        type: "vectorSearch",
        definition: questionVectorIndexDefinition,
      });
    const [existing] = await vectors.listSearchIndexes(questionVectorIndexName).toArray();
    if (!existing) {
      await create();
    } else if (
      !vectorDefinitionCovers(
        (existing as Document).latestDefinition,
        questionVectorIndexDefinition,
      )
    ) {
      // A vector index is not updated in place here: a changed one is dropped and made again.
      await vectors.dropSearchIndex(questionVectorIndexName);
      const deadline = Date.now() + dropWaitMs;
      while ((await vectors.listSearchIndexes(questionVectorIndexName).toArray()).length > 0) {
        if (Date.now() > deadline) {
          throw new Error(`The old ${questionVectorIndexName} index was not dropped in time.`);
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await create();
    }
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
