import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { policySchema } from "./0010-policies";
import { ensureCollection } from "./helpers";
import type { Migration } from "./types";

/*
 * The policy link guard. An FAQ change that links a policy's sections increments the policy's
 * linkGuard in its transaction, and a publish writes the same policy record, so the two conflict
 * and one of them retries. Without it, a publish could miss an FAQ that started linking one of
 * the sections it changes while it ran, and leave that FAQ unflagged. The field is a counter and
 * nothing reads it; existing policies need no change, as an absent field counts as zero.
 */

/** The policy validator with the link guard. */
export function policySchemaWithLinkGuard(): Document {
  const schema = structuredClone(policySchema);
  schema.properties.linkGuard = { bsonType: ["int", "long"], minimum: 1 };
  return schema;
}

export const policyLinkGuardMigration: Migration = {
  id: 13,
  name: "add the policy link guard",
  async up(db: Db) {
    await ensureCollection(db, collections.policies, policySchemaWithLinkGuard());
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
