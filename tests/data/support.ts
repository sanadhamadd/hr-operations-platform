import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

import { inject } from "vitest";

import {
  createMongoClient,
  createUserClient,
  type Db,
  type MongoClient,
} from "@/lib/data/internal/connection";
import type { Migration } from "@/lib/data/internal/migrations";
import { setUpDatabase, userNames } from "@/lib/data/internal/setup";

/**
 * A database name unique to one test file (and optional tag): test_<name>_<8 hex>. The readable
 * part is reduced to [a-z0-9_] and cut to 40 characters, so the whole name stays at most 54
 * characters, under MongoDB's 64-character limit.
 */
export function testDatabaseName(
  file: string,
  tag = "",
  random = randomBytes(4).toString("hex"),
): string {
  const readable = `${basename(file).replace(/\.test\.ts$|\.ts$/, "")}${tag ? `_${tag}` : ""}`
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .slice(0, 40);
  return `test_${readable}_${random}`;
}

export type TestDatabase = {
  name: string;
  root: Db;
  admin: Db;
  app: Db;
  /** Connects as root to another database on the same server. */
  rootClient: MongoClient;
  /** Opens an additional connection as the migration user, for concurrency tests. */
  connectAdmin(): MongoClient;
  drop(): Promise<void>;
};

/**
 * Creates a fresh database with the project's roles and users, prepared by the same setup code
 * the application uses, and returns connections as root, the migration user and the app user.
 */
export async function createTestDatabase(
  fileUrl: string,
  options: { tag?: string; migrations?: readonly Migration[] } = {},
): Promise<TestDatabase> {
  const rootUrl = inject("mongoRootUrl");
  const name = testDatabaseName(fileURLToPath(fileUrl), options.tag);
  const appPassword = randomBytes(18).toString("base64url");
  const adminPassword = randomBytes(18).toString("base64url");

  await setUpDatabase({
    rootUrl,
    database: name,
    appPassword,
    adminPassword,
    migrations: options.migrations,
  });

  const rootClient = createMongoClient(rootUrl);
  const adminClient = createUserClient(rootUrl, name, {
    username: userNames.admin,
    password: adminPassword,
  });
  const appClient = createUserClient(rootUrl, name, {
    username: userNames.app,
    password: appPassword,
  });

  const extraClients: MongoClient[] = [];

  return {
    name,
    root: rootClient.db(name),
    admin: adminClient.db(name),
    app: appClient.db(name),
    rootClient,
    connectAdmin() {
      const client = createUserClient(rootUrl, name, {
        username: userNames.admin,
        password: adminPassword,
      });
      extraClients.push(client);
      return client;
    },
    async drop() {
      await Promise.all([appClient, adminClient, ...extraClients].map((client) => client.close()));
      const db = rootClient.db(name);
      await db.dropDatabase();
      await db.command({ dropAllUsersFromDatabase: 1 });
      await db.command({ dropAllRolesFromDatabase: 1 });
      await rootClient.close();
    },
  };
}

/** The Unauthorized error the server returns for an action the user's roles do not grant. */
export const unauthorized = { code: 13, codeName: "Unauthorized" };
export const validationFailed = { code: 121 };
