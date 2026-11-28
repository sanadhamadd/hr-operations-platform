import "server-only";

import type { Db, MongoClient } from "mongodb";

import { readDataConfig } from "./config";
import { createMongoClient } from "./connection";

// Kept on globalThis so that development reloads reuse one connection pool instead of opening a
// new one for every reloaded module.
const shared = globalThis as typeof globalThis & { hrOperationsDataClient?: MongoClient };

/**
 * Returns the application database, connected as the least-privileged application user. Only the
 * modules in src/lib/data/access may call this; they scope every query to the viewer.
 */
export function getDatabase(): Db {
  const { url, database } = readDataConfig();
  shared.hrOperationsDataClient ??= createMongoClient(url);
  return shared.hrOperationsDataClient.db(database);
}
