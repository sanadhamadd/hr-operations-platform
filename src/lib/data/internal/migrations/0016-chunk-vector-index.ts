import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { localModel } from "../embeddings";
import { definitionCovers } from "./0015-chunk-search-index";
import type { Migration } from "./types";

/*
 * The vector index over the chunks' embeddings, for search by meaning. Vectors are compared by
 * cosine similarity; kind, audiences and the embedding's model are filter fields, so a vector
 * search filters on all three inside the search and a chunk of another kind, audience or model is
 * never scored or returned. The number of dimensions is the local model's: a model of another
 * size needs a migration of its own. The index builds in the background, like the keyword index.
 */

export const chunkVectorIndexName = "chunk_vector";

/** How long a migration waits for a dropped vector index to go before making it again. */
const dropWaitMs = 120_000;

export const chunkVectorIndexDefinition: Document = {
  fields: [
    {
      type: "vector",
      path: "embedding",
      numDimensions: localModel.dimensions,
      similarity: "cosine",
    },
    { type: "filter", path: "kind" },
    { type: "filter", path: "audiences" },
    { type: "filter", path: "embeddingModel" },
  ],
};

/**
 * Whether a stored vector index definition holds every field of `wanted`. The fields are a list
 * the server may return in another order, so each wanted field is matched by its path.
 */
export function vectorDefinitionCovers(actual: unknown, wanted: Document): boolean {
  const fields = (actual as { fields?: unknown } | null)?.fields;
  if (!Array.isArray(fields)) return false;
  const byPath = new Map(
    fields
      .filter((field): field is Document => field !== null && typeof field === "object")
      .map((field) => [field.path, field]),
  );
  return (wanted.fields as Document[]).every((field) =>
    definitionCovers(byPath.get(field.path), field),
  );
}

export const chunkVectorIndexMigration: Migration = {
  id: 16,
  name: "add the vector search index over the chunks",
  async up(db: Db) {
    const chunks = db.collection(collections.knowledgeChunks);
    const [existing] = await chunks.listSearchIndexes(chunkVectorIndexName).toArray();
    if (!existing) {
      await chunks.createSearchIndex({
        name: chunkVectorIndexName,
        type: "vectorSearch",
        definition: chunkVectorIndexDefinition,
      });
    } else if (
      !vectorDefinitionCovers((existing as Document).latestDefinition, chunkVectorIndexDefinition)
    ) {
      // The local search server does not update a vector index in place, so a changed one is
      // dropped and made again; vector search finds nothing until it is rebuilt, as when new.
      await chunks.dropSearchIndex(chunkVectorIndexName);
      // The drop finishes in the background; a new index of the same name must wait for it.
      const deadline = Date.now() + dropWaitMs;
      while ((await chunks.listSearchIndexes(chunkVectorIndexName).toArray()).length > 0) {
        if (Date.now() > deadline) {
          throw new Error(`The old ${chunkVectorIndexName} index was not dropped in time.`);
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await chunks.createSearchIndex({
        name: chunkVectorIndexName,
        type: "vectorSearch",
        definition: chunkVectorIndexDefinition,
      });
    }
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
