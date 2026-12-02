import type { Db } from "mongodb";

import { collections } from "../collections";
import { ensureIndexes } from "./helpers";
import { directoryCollation } from "./0006-paging-indexes";
import type { Migration } from "./types";

export const teamIndexMigration: Migration = {
  id: 7,
  name: "add the index a person's team page reads in name order",
  async up(db: Db) {
    // One manager's reports in the directory's name order and collation, so a team page is read in
    // order from the index, like the directory's pages.
    await ensureIndexes(db.collection(collections.people), [
      {
        name: "managerId_name_sort",
        key: { managerId: 1, "name.family": 1, "name.given": 1, _id: 1 },
        collation: directoryCollation,
      },
    ]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
