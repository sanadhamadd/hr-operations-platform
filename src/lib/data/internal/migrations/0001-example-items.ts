import type { Db } from "mongodb";

import { collections } from "../collections";
import { ensureCollection, ensureIndexes } from "./helpers";
import type { Migration } from "./types";

/** Proves the migration pattern on one example collection. Milestone 1 replaces it. */
export const exampleItemsMigration: Migration = {
  id: 1,
  name: "create exampleItems",
  async up(db: Db) {
    await ensureCollection(db, collections.exampleItems, {
      bsonType: "object",
      additionalProperties: false,
      required: ["_id", "title", "status", "createdAt"],
      properties: {
        _id: { bsonType: "objectId" },
        title: { bsonType: "string", minLength: 1, maxLength: 200 },
        status: { enum: ["draft", "published"] },
        createdAt: { bsonType: "date" },
      },
    });

    await ensureIndexes(db.collection(collections.exampleItems), [
      { name: "title_unique", key: { title: 1 }, unique: true },
      { name: "status_createdAt", key: { status: 1, createdAt: -1 } },
    ]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
