import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { grantClockToleranceMs } from "./0009-enrolment-grants";
import { ensureCollection, ensureIndexes } from "./helpers";
import type { Migration } from "./types";

const uuid = {
  bsonType: "string",
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z",
};

/**
 * One use of an enrolment grant: the grant it spends (its _id is the grant's), the account, the
 * authenticator enrolled with it, and when. Only inserted, so the unique _id makes a grant single-use.
 */
export const enrolmentGrantUseSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "authUserId", "factorId", "usedAt"],
  properties: {
    _id: { bsonType: "objectId" },
    authUserId: uuid,
    factorId: uuid,
    usedAt: { bsonType: "date" },
  },
};

/**
 * Checked at each insert, as a grant's createdAt is (see migration 9): usedAt is no earlier than a
 * few seconds before the database's own time, so no writer can date a use back past a reset. Inside
 * a transaction $$NOW trails the clock, so it bounds usedAt only from below; a use dated ahead is
 * ignored on the read side instead.
 */
export const enrolmentGrantUseInsertExpr: Document = {
  $gte: ["$usedAt", { $subtract: ["$$NOW", grantClockToleranceMs] }],
};

export const enrolmentGrantUsesMigration: Migration = {
  id: 26,
  name: "add the use records that spend enrolment grants",
  async up(db: Db) {
    await ensureCollection(db, collections.enrolmentGrantUses, enrolmentGrantUseSchema, {
      insertExpr: enrolmentGrantUseInsertExpr,
    });
    // An account's newest use first; _id breaks a tie between uses in the same millisecond.
    await ensureIndexes(db.collection(collections.enrolmentGrantUses), [
      { name: "authUserId_newest", key: { authUserId: 1, usedAt: -1, _id: -1 } },
    ]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
