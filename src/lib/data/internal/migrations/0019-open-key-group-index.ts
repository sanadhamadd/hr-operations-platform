import type { Db } from "mongodb";

import { collections } from "../collections";
import { ensureIndexes } from "./helpers";
import type { Migration } from "./types";

export const openKeyGroupIndexMigration: Migration = {
  id: 19,
  name: "add the index resolving a question group reads its open key by",
  async up(db: Db) {
    // Resolving a group deletes its open key by group id; without this index that delete scans
    // every open key inside the resolving transaction.
    await ensureIndexes(db.collection(collections.openKeys), [
      { name: "groupId", key: { groupId: 1 } },
    ]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
