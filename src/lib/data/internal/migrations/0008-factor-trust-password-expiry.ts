import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { ensureCollection } from "./helpers";
import type { Migration } from "./types";

// Patterns end in \z, not $, which would also accept a trailing newline.
const uuid = {
  bsonType: "string",
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\z",
};

/**
 * The trust registry, as migration 5 made it, plus passwordExpiresAt: set by an authenticator
 * reset run with --expire-password, it is the deadline before which the member may choose a new
 * password from a reset link without a second factor. Every other field is unchanged and
 * additionalProperties stays false.
 */
export const factorTrustSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "trustedFactorIds", "updatedAt", "version"],
  properties: {
    _id: uuid,
    trustedFactorIds: { bsonType: "array", uniqueItems: true, maxItems: 2, items: uuid },
    resetAt: { bsonType: "date" },
    passwordExpiresAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
    version: { bsonType: "int", minimum: 1 },
  },
};

/**
 * One use of a password expiry: _id is the account id, a colon and the expiry's deadline in epoch
 * milliseconds, so a second use of the same expiry is a duplicate key. A later reset records a
 * new deadline, and so a new _id.
 */
export const passwordExpiryUseSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "usedAt"],
  properties: {
    _id: {
      bsonType: "string",
      pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9]{13}\\z",
    },
    usedAt: { bsonType: "date" },
  },
};

export const factorTrustPasswordExpiryMigration: Migration = {
  id: 8,
  name: "let an authenticator reset expire the password, for one use",
  async up(db: Db) {
    // Only widens the validator, so every existing entry still satisfies it.
    await ensureCollection(db, collections.factorTrust, factorTrustSchema);
    await ensureCollection(db, collections.passwordExpiryUses, passwordExpiryUseSchema);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
