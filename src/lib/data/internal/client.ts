import "server-only";

import { createHash } from "node:crypto";

import type { Db, MongoClient } from "mongodb";

import { readDataConfig } from "./config";
import { createMongoClient } from "./connection";

type Connection = { client: MongoClient; db: Db };

// Kept on globalThis so that development reloads reuse one connection pool instead of opening a
// new one for every reloaded module. Keyed by the raw settings, so a different URL or database (a
// test worker running another file) never reuses a connection meant for something else. The key is
// a hash, so the URL's password is never kept as a map key.
const shared = globalThis as typeof globalThis & {
  hrOperationsDataConnections?: Map<string, Connection>;
};

/**
 * Returns the application database, connected as the least-privileged application user. Only the
 * modules in src/lib/data/access may call this; they scope every query to the viewer.
 *
 * The settings are checked and the client is created once per process for each URL and database,
 * not on every call: checking parses the connection string with the driver, which is not free.
 */
export function getDatabase(env: Record<string, string | undefined> = process.env): Db {
  // The provisioner grants people.manage and belongs to the command line alone. Its connection
  // string in the application's environment (say, copied into .env.local) is refused, so the
  // application never starts with it.
  // So do the form publisher's, the only writer of forms, and the retention command's.
  for (const name of ["MONGODB_PROVISIONER_URL", "MONGODB_FORMS_URL", "MONGODB_RETENTION_URL"]) {
    if (env[name]) {
      throw new Error(
        `${name} must not be in the application's environment; it belongs in .env.data, for ` +
          "the command line only.",
      );
    }
  }
  const key = createHash("sha256")
    .update(`${env.MONGODB_URL ?? ""}\n${env.MONGODB_DATABASE ?? ""}`)
    .digest("hex");
  const connections = (shared.hrOperationsDataConnections ??= new Map());

  let connection = connections.get(key);
  if (!connection) {
    const { url, database } = readDataConfig(env);
    // A short server selection: when MongoDB is unreachable, a request fails closed within about
    // two seconds instead of the driver's default thirty.
    const client = createMongoClient(url, { serverSelectionTimeoutMS: 2_000 });
    connection = { client, db: client.db(database) };
    connections.set(key, connection);
  }
  return connection.db;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
