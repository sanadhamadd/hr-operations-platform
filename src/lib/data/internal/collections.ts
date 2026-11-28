/**
 * Collection names, in one place so that roles, migrations and data access cannot drift apart.
 * Each entry notes its future shard key; nothing is sharded today.
 */
export const collections = {
  /** Example collection that proves the migration pattern. Shard key: none, test data only. */
  exampleItems: "exampleItems",
  /** Reference data, a few dozen documents. Shard key: none; stays unsharded. */
  departments: "departments",
  /** Reference data, a few dozen documents. Shard key: none; stays unsharded. */
  locations: "locations",
  /**
   * One document per person. Future shard key: { departmentId: 1, _id: 1 }. departmentId keeps
   * department lists and most "my team" queries on one shard; the _id suffix keeps chunks
   * splittable, since departmentId alone has few distinct values. Cost: a department transfer
   * changes the shard key, which MongoDB handles as a move of the document between shards; transfers
   * are rare, so targeted department reads are worth it. A hashed _id key would avoid moves but
   * spread every department and team query across all shards.
   */
  people: "people",
  schemaMigrations: "schemaMigrations",
  schemaMigrationLocks: "schemaMigrationLocks",
} as const;

/** Collections holding application data, as opposed to the migration bookkeeping. */
export const applicationCollections: readonly string[] = [
  collections.exampleItems,
  collections.departments,
  collections.locations,
  collections.people,
];
