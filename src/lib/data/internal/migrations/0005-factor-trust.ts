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
 * The authenticators the app trusts for one account. A verified factor counts for HR access only
 * when its id is listed here; Supabase alone can mark a factor verified, so this list, written only
 * by the people service and the provisioner, is what makes a factor the member's own. resetAt is
 * the last authenticator reset: tokens issued before it no longer count for HR access.
 */
const factorTrustSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "trustedFactorIds", "updatedAt", "version"],
  properties: {
    _id: uuid,
    trustedFactorIds: { bsonType: "array", uniqueItems: true, maxItems: 2, items: uuid },
    resetAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
    version: { bsonType: "int", minimum: 1 },
  },
};

export const factorTrustMigration: Migration = {
  id: 5,
  name: "add the factor trust registry",
  async up(db: Db) {
    await ensureCollection(db, collections.factorTrust, factorTrustSchema);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
