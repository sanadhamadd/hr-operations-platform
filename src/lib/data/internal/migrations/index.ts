import { exampleItemsMigration } from "./0001-example-items";
import { peopleAndOrganisationMigration } from "./0002-people-and-organisation";
import { membershipsAuditAndGuardsMigration } from "./0003-memberships-audit-and-guards";
import type { Migration } from "./types";

export { applyMigrations, type ApplyOptions, type ApplyResult } from "./runner";
export { ensureCollection, ensureIndexes } from "./helpers";
export { MigrationError, type Migration } from "./types";

/** Every migration, in id order. Append only. */
export const migrations: readonly Migration[] = [
  exampleItemsMigration,
  peopleAndOrganisationMigration,
  membershipsAuditAndGuardsMigration,
];
