import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import type { Migration } from "./types";

/*
 * The keyword search index over the searchable chunks. Text is matched with the English analyzer;
 * kind and audiences are filter fields, so the audience filter runs inside the search and a chunk
 * outside the viewer's audiences is never scored or returned. The index builds in the background:
 * a search before it is ready finds nothing rather than failing.
 */

export const chunkSearchIndexName = "chunk_keyword";

export const chunkSearchIndexDefinition: Document = {
  analyzer: "lucene.english",
  searchAnalyzer: "lucene.english",
  mappings: {
    dynamic: false,
    fields: {
      text: { type: "string", analyzer: "lucene.english" },
      kind: { type: "token" },
      audiences: { type: "token" },
      sourceId: { type: "objectId" },
    },
  },
};

/**
 * Whether `actual` holds every key of `wanted` with the same value. The server adds its own
 * defaults to a stored definition, so only the keys this migration sets are compared.
 */
export function definitionCovers(actual: unknown, wanted: unknown): boolean {
  if (wanted === null || typeof wanted !== "object") return actual === wanted;
  if (actual === null || typeof actual !== "object") return false;
  if (Array.isArray(wanted) !== Array.isArray(actual)) return false;
  return Object.entries(wanted).every(([key, value]) =>
    definitionCovers((actual as Record<string, unknown>)[key], value),
  );
}

export const chunkSearchIndexMigration: Migration = {
  id: 15,
  name: "add the keyword search index over the chunks",
  async up(db: Db) {
    const chunks = db.collection(collections.knowledgeChunks);
    const [existing] = await chunks.listSearchIndexes(chunkSearchIndexName).toArray();
    if (!existing) {
      await chunks.createSearchIndex({
        name: chunkSearchIndexName,
        definition: chunkSearchIndexDefinition,
      });
    } else if (
      !definitionCovers((existing as Document).latestDefinition, chunkSearchIndexDefinition)
    ) {
      await chunks.updateSearchIndex(chunkSearchIndexName, chunkSearchIndexDefinition);
    }
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
