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

/** The connection strings for the command line alone, refused in the application's environment. */
const commandLineUrls = [
  "MONGODB_PROVISIONER_URL",
  "MONGODB_INDEXER_URL",
  "MONGODB_FORMS_URL",
  "MONGODB_RETENTION_URL",
  "MONGODB_NOTIFIER_URL",
];

/** The application user, as setup.ts creates it; a test keeps the two equal. */
export const appUser = "hr-app";

/**
 * The user a connection string signs in as, percent-decoded, or null when it names none. Read from
 * the text before the host list, which may hold several comma-separated hosts the URL class
 * can't parse.
 */
export function urlUser(url: string | undefined): string | null {
  const authority = /^mongodb(?:\+srv)?:\/\/([^/?#]*)/i.exec(url ?? "")?.[1] ?? "";
  const at = authority.lastIndexOf("@");
  if (at < 0) return null;
  const raw = authority.slice(0, at).split(":")[0]!;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Returns the application database, connected as the least-privileged application user. Only the
 * modules in src/lib/data/access may call this; they scope every query to the viewer.
 *
 * The settings are checked and the client is created once per process for each URL and database,
 * not on every call: checking parses the connection string with the driver, which is not free.
 */
export function getDatabase(env: Record<string, string | undefined> = process.env): Db {
  // The command-line credentials belong in .env.data alone: the provisioner's grants people.manage,
  // the indexer's writes the searchable chunks, the form publisher's is the only writer of forms,
  // the retention command's dates answers for deletion, and the notifier's writes notices. Any of
  // them in the application's environment (say, copied into .env.local) is refused at the first
  // data read, before anything connects. MONGODB_URL itself must sign in as the application
  // user: any other user, a command-line one or a web-held writer such as the request or
  // people-admin user, is refused, so the reads never run with a writer's privileges. A URL naming
  // no user has no credentials and no privileges.
  for (const name of commandLineUrls) {
    if (env[name]) {
      throw new Error(
        `${name} must not be in the application's environment; it belongs in .env.data, for ` +
          "the command line only.",
      );
    }
  }
  const user = urlUser(env.MONGODB_URL);
  if (user !== null && user !== appUser) {
    throw new Error(
      "MONGODB_URL connects as another database user; the application uses the application user.",
    );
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
