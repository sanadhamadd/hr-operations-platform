import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { requestEventSchema } from "./0023-forms-and-requests";
import { ensureCollection } from "./helpers";
import type { Migration } from "./types";

/**
 * How a step was decided, on a step_decided event: approved, rejected, skipped, or auto_skipped
 * (the top of the organisation skipped at submit). Events written before it have none, which still
 * passes, and makes no "moved to HR" notice.
 */
export const stepDecidedOutcomes = ["approved", "rejected", "skipped", "auto_skipped"] as const;

/** The request outbox's validator with the optional outcome, allowed on step_decided alone. */
export function requestEventSchemaWithOutcome(): Document {
  const schema = structuredClone(requestEventSchema);
  schema.properties.outcome = { enum: [...stepDecidedOutcomes] };
  schema.dependencies = { outcome: { properties: { kind: { enum: ["step_decided"] } } } };
  return schema;
}

export const stepDecidedOutcomeMigration: Migration = {
  id: 28,
  name: "let a step_decided event say how the step was decided",
  async up(db: Db) {
    await ensureCollection(db, collections.requestEvents, requestEventSchemaWithOutcome());
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
