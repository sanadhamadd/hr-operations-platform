import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { ensureCollection, ensureIndexes } from "./helpers";
import type { Migration } from "./types";

/** How long an enrolment grant's code can be used, in milliseconds. */
export const enrolmentGrantWindowMs = 4 * 60 * 60 * 1000;

/**
 * How far an inserted grant's createdAt may trail the database clock, and how far a read may let
 * it run ahead of its own clock, in milliseconds.
 */
export const grantClockToleranceMs = 5_000;

/** The reasons the provisioner issues a grant for. None of them comes from the application. */
export const enrolmentGrantReasons = ["provision", "bootstrap", "reset"] as const;

const uuid = {
  bsonType: "string",
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z",
};

/** One grant: the account, the hash of its one-time code, why and by whom, and its window. */
export const enrolmentGrantSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "authUserId", "codeHash", "reason", "issuedBy", "createdAt", "allowedUntil"],
  properties: {
    _id: { bsonType: "objectId" },
    authUserId: uuid,
    codeHash: { bsonType: "string", pattern: "^[0-9a-f]{64}\\z" },
    reason: { enum: [...enrolmentGrantReasons] },
    issuedBy: { oneOf: [uuid, { enum: ["none"] }] },
    createdAt: { bsonType: "date" },
    allowedUntil: { bsonType: "date" },
  },
};

/**
 * Checked at each insert: createdAt is no earlier than a few seconds before the database's own
 * time, so no writer can date a grant back past a reset; and the window is exactly four hours from
 * createdAt. Inside a transaction $$NOW is the transaction's read time, which on an idle database
 * trails the clock by up to the replica set's no-op write interval (about ten seconds), so it can
 * bound createdAt only from below: an upper bound would refuse honest grants. A grant dated ahead
 * of the clock is therefore refused on the read side, which ignores any grant whose createdAt is
 * later than its own now plus the tolerance.
 */
export const enrolmentGrantInsertExpr: Document = {
  $and: [
    { $gte: ["$createdAt", { $subtract: ["$$NOW", grantClockToleranceMs] }] },
    { $eq: [{ $subtract: ["$allowedUntil", "$createdAt"] }, enrolmentGrantWindowMs] },
  ],
};

export const enrolmentGrantsMigration: Migration = {
  id: 9,
  name: "add the provisioner's enrolment grants",
  async up(db: Db) {
    await ensureCollection(db, collections.enrolmentGrants, enrolmentGrantSchema, {
      insertExpr: enrolmentGrantInsertExpr,
    });
    // An account's newest grant first; _id breaks a tie between grants made in the same
    // millisecond.
    await ensureIndexes(db.collection(collections.enrolmentGrants), [
      { name: "authUserId_newest", key: { authUserId: 1, createdAt: -1, _id: -1 } },
    ]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
