import type { Db } from "mongodb";

import { collections } from "../collections";
import { ensureIndexes } from "./helpers";
import type { Migration } from "./types";

/** The index HR's queue reads requests at a step by, oldest first with the id as a tie-break. */
export const requestQueueIndexName = "currentKind_submittedAt_id";

export const requestQueueIndexMigration: Migration = {
  id: 25,
  name: "order the requests at a step by time and id, so HR's queue reads them from the index",
  async up(db: Db) {
    // HR's queue reads the requests at a step oldest first, ties broken by id, a page or a batch at
    // a time. currentKind_submittedAt orders by time alone, so each read fetched and sorted every
    // request at that step in memory before it returned the first. This index holds the tie-break
    // too and replaces currentKind_submittedAt, its prefix. It is created first and the old one is
    // dropped only once it exists, so the queue always has one; run again, or after stopping
    // between the two, it creates nothing and drops only what is left.
    const requests = db.collection(collections.requests);
    await ensureIndexes(requests, [
      { name: requestQueueIndexName, key: { currentKind: 1, submittedAt: 1, _id: 1 } },
    ]);
    if ((await requests.indexes()).some((index) => index.name === "currentKind_submittedAt")) {
      await requests.dropIndex("currentKind_submittedAt");
    }
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
