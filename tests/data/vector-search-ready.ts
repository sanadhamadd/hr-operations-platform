import { expect, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db } from "@/lib/data/internal/connection";
import { chunkVectorIndexName } from "@/lib/data/internal/migrations/0016-chunk-vector-index";

/** How many chunks the readiness search may return; a test file stays well under it. */
const searchReach = 1_000;

/**
 * Waits until vector search can find every chunk of each source that holds a vector of `model`.
 *
 * The indexer writes each chunk's vector with its own update, and the search index catches up with
 * those writes over time, so one chunk being searchable says nothing about the others: an FAQ's
 * answer chunk can be found while its phrasing chunk, the one a question matches, is not yet. The
 * wait compares the chunks the database holds with a vector against those an exact search returns,
 * by id. An exact search scores every chunk, so whether one is returned depends only on whether the
 * index holds it, never on an approximate search's recall.
 */
export async function chunksVectorSearchable(
  root: Db,
  sourceIds: readonly unknown[],
  model: string,
  queryVector: number[],
) {
  const chunks = root.collection(collections.knowledgeChunks);
  const owned = { sourceId: { $in: [...sourceIds] }, embeddingModel: model };
  const wanted = (await chunks.find(owned, { projection: { _id: 1 } }).toArray())
    .map((chunk) => String(chunk._id))
    .sort();
  // Each source must have a chunk with a vector, or the wait would pass on nothing.
  const holders = await chunks.distinct("sourceId", owned);
  expect(holders).toHaveLength(sourceIds.length);
  // Every chunk must be within the search's reach, or the comparison below could never hold.
  expect(await chunks.countDocuments({ embeddingModel: model })).toBeLessThanOrEqual(searchReach);
  await vi.waitFor(
    async () => {
      const found = await chunks
        .aggregate([
          {
            $vectorSearch: {
              index: chunkVectorIndexName,
              path: "embedding",
              queryVector,
              exact: true,
              limit: searchReach,
              filter: { embeddingModel: { $eq: model } },
            },
          },
          { $match: { sourceId: { $in: [...sourceIds] } } },
          { $project: { _id: 1 } },
        ])
        .toArray();
      expect(found.map((chunk) => String(chunk._id)).sort()).toEqual(wanted);
    },
    { timeout: 60_000, interval: 250 },
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
