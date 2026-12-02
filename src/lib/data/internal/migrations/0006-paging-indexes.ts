import type { Db } from "mongodb";

import { collections } from "../collections";
import { ensureIndexes } from "./helpers";
import type { Migration } from "./types";

/**
 * The collation the people directory sorts and pages with: English rules, case and accents
 * compared as people expect ("de la Cruz" beside "Dean", "Éva" beside "Eva"). The access layer uses
 * this same value for the sort, the paging filter and these indexes, so the three never disagree.
 */
export const directoryCollation = { locale: "en", strength: 2 } as const;

export const pagingIndexesMigration: Migration = {
  id: 6,
  name: "add the indexes the directory and history pages read in order",
  async up(db: Db) {
    await ensureIndexes(db.collection(collections.people), [
      {
        name: "name_sort",
        key: { "name.family": 1, "name.given": 1, _id: 1 },
        collation: directoryCollation,
      },
      {
        name: "departmentId_name_sort",
        key: { departmentId: 1, "name.family": 1, "name.given": 1, _id: 1 },
        collation: directoryCollation,
      },
    ]);
    // Newest first with a tie-break, so a page of one or two targets reads in order from the index.
    // It replaces target_at, its prefix: left in place, the planner may pick target_at for a page,
    // which orders by time alone and so needs a sort in memory to break ties.
    const auditEvents = db.collection(collections.auditEvents);
    await ensureIndexes(auditEvents, [
      {
        name: "target_at_id",
        key: { "target.type": 1, "target.id": 1, at: -1, _id: -1 },
      },
    ]);
    if ((await auditEvents.indexes()).some((index) => index.name === "target_at")) {
      await auditEvents.dropIndex("target_at");
    }
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
