/** Collection names, in one place so that roles, migrations and data access cannot drift apart. */
export const collections = {
  /** Example collection that proves the migration and role pattern; replaced in milestone 1. */
  exampleItems: "exampleItems",
  schemaMigrations: "schemaMigrations",
  schemaMigrationLocks: "schemaMigrationLocks",
} as const;

/** Collections holding application data, as opposed to the migration bookkeeping. */
export const applicationCollections: readonly string[] = [collections.exampleItems];
