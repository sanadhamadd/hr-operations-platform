import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

import { inject } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import {
  createMongoClient,
  createUserClient,
  type Db,
  type Document,
  type MongoClient,
} from "@/lib/data/internal/connection";
import type { Migration } from "@/lib/data/internal/migrations";
import { createProvisioner } from "@/lib/data/internal/provisioner/provisioner";
import { setUpDatabase, userNames } from "@/lib/data/internal/setup";

/** Each test database's provisioner connection, so fixtures can grant as the command line does. */
const provisionerClients = new Map<string, MongoClient>();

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

export type TestUser =
  | "root"
  | "admin"
  | "peopleAdmin"
  | "provisioner"
  | "app"
  | "contentAdmin"
  | "indexer"
  | "questions"
  | "requests"
  | "forms"
  | "retention"
  | "notifier"
  | "notices"
  | "suggestions"
  | "accessLog";

export type TestDatabase = {
  name: string;
  /**
   * The database as `user`, after asserting through connectionStatus that the connection is
   * authenticated as exactly that user, so no test can pass while connected as someone else.
   */
  as(user: TestUser): Promise<Db>;
  /** Root's client, for reaching another database on the same server. */
  rootClient: MongoClient;
  /** An additional, asserted connection as the migration user, for concurrency tests. */
  connectAdmin(): Promise<Db>;
  /** A new, separate and asserted connection as a database user, for concurrency tests. */
  connect(user: Exclude<TestUser, "root">): Promise<Db>;
  drop(): Promise<void>;
};

type AuthenticatedUser = { user: string; db: string };

async function assertConnectedAs(db: Db, expected: AuthenticatedUser): Promise<Db> {
  const status = await db.command({ connectionStatus: 1 });
  const users = (status.authInfo as { authenticatedUsers: AuthenticatedUser[] }).authenticatedUsers;
  if (users.length !== 1 || users[0].user !== expected.user || users[0].db !== expected.db) {
    throw new Error(
      `Expected a connection as ${expected.user}@${expected.db}, got ${JSON.stringify(users)}.`,
    );
  }
  return db;
}

function rootUser(rootUrl: string): AuthenticatedUser {
  const url = new URL(rootUrl);
  return {
    user: decodeURIComponent(url.username),
    db: url.searchParams.get("authSource") ?? "admin",
  };
}

/** Drops `name` with its users and roles, as root: what a failed createTestDatabase made. */
async function dropMade(rootUrl: string, name: string): Promise<void> {
  const root = createMongoClient(rootUrl);
  try {
    const db = root.db(name);
    await db.command({ dropAllUsersFromDatabase: 1 });
    await db.command({ dropAllRolesFromDatabase: 1 });
    await db.dropDatabase();
  } finally {
    await root.close();
  }
}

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
  const peopleAdminPassword = randomBytes(18).toString("base64url");
  const provisionerPassword = randomBytes(18).toString("base64url");
  const adminPassword = randomBytes(18).toString("base64url");
  const contentAdminPassword = randomBytes(18).toString("base64url");
  const indexerPassword = randomBytes(18).toString("base64url");
  const questionsPassword = randomBytes(18).toString("base64url");
  const requestsPassword = randomBytes(18).toString("base64url");
  const formsPassword = randomBytes(18).toString("base64url");
  const retentionPassword = randomBytes(18).toString("base64url");
  const notifierPassword = randomBytes(18).toString("base64url");
  const noticesPassword = randomBytes(18).toString("base64url");
  const suggestionsPassword = randomBytes(18).toString("base64url");
  const accessLogPassword = randomBytes(18).toString("base64url");

  try {
    await setUpDatabase({
      rootUrl,
      database: name,
      appPassword,
      peopleAdminPassword,
      provisionerPassword,
      adminPassword,
      contentAdminPassword,
      indexerPassword,
      questionsPassword,
      requestsPassword,
      formsPassword,
      retentionPassword,
      notifierPassword,
      noticesPassword,
      suggestionsPassword,
      accessLogPassword,
      migrations: options.migrations,
    });
  } catch (error) {
    // A setup that failed partway may have made the database, its users or its roles: none of them
    // is left behind. The setup's own error is the one thrown.
    await dropMade(rootUrl, name).catch(() => {});
    throw error;
  }

  const rootClient = createMongoClient(rootUrl);
  const adminClient = createUserClient(rootUrl, name, {
    username: userNames.admin,
    password: adminPassword,
  });
  const peopleAdminClient = createUserClient(rootUrl, name, {
    username: userNames.peopleAdmin,
    password: peopleAdminPassword,
  });
  const provisionerClient = createUserClient(rootUrl, name, {
    username: userNames.provisioner,
    password: provisionerPassword,
  });
  const appClient = createUserClient(rootUrl, name, {
    username: userNames.app,
    password: appPassword,
  });
  const contentAdminClient = createUserClient(rootUrl, name, {
    username: userNames.contentAdmin,
    password: contentAdminPassword,
  });
  const indexerClient = createUserClient(rootUrl, name, {
    username: userNames.indexer,
    password: indexerPassword,
  });
  const questionsClient = createUserClient(rootUrl, name, {
    username: userNames.questions,
    password: questionsPassword,
  });
  const requestsClient = createUserClient(rootUrl, name, {
    username: userNames.requests,
    password: requestsPassword,
  });
  const formsClient = createUserClient(rootUrl, name, {
    username: userNames.forms,
    password: formsPassword,
  });
  const retentionClient = createUserClient(rootUrl, name, {
    username: userNames.retention,
    password: retentionPassword,
  });
  const notifierClient = createUserClient(rootUrl, name, {
    username: userNames.notifier,
    password: notifierPassword,
  });
  const noticesClient = createUserClient(rootUrl, name, {
    username: userNames.notices,
    password: noticesPassword,
  });
  const suggestionsClient = createUserClient(rootUrl, name, {
    username: userNames.suggestions,
    password: suggestionsPassword,
  });
  const accessLogClient = createUserClient(rootUrl, name, {
    username: userNames.accessLog,
    password: accessLogPassword,
  });

  provisionerClients.set(name, provisionerClient);
  const extraClients: MongoClient[] = [];
  const clients = {
    root: rootClient,
    admin: adminClient,
    peopleAdmin: peopleAdminClient,
    provisioner: provisionerClient,
    app: appClient,
    contentAdmin: contentAdminClient,
    indexer: indexerClient,
    questions: questionsClient,
    requests: requestsClient,
    forms: formsClient,
    retention: retentionClient,
    notifier: notifierClient,
    notices: noticesClient,
    suggestions: suggestionsClient,
    accessLog: accessLogClient,
  };
  const expected: Record<TestUser, AuthenticatedUser> = {
    root: rootUser(rootUrl),
    admin: { user: userNames.admin, db: name },
    peopleAdmin: { user: userNames.peopleAdmin, db: name },
    provisioner: { user: userNames.provisioner, db: name },
    app: { user: userNames.app, db: name },
    contentAdmin: { user: userNames.contentAdmin, db: name },
    indexer: { user: userNames.indexer, db: name },
    questions: { user: userNames.questions, db: name },
    requests: { user: userNames.requests, db: name },
    forms: { user: userNames.forms, db: name },
    retention: { user: userNames.retention, db: name },
    notifier: { user: userNames.notifier, db: name },
    notices: { user: userNames.notices, db: name },
    suggestions: { user: userNames.suggestions, db: name },
    accessLog: { user: userNames.accessLog, db: name },
  };

  return {
    name,
    as: (user) => assertConnectedAs(clients[user].db(name), expected[user]),
    rootClient,
    connect(user) {
      const password = {
        admin: adminPassword,
        peopleAdmin: peopleAdminPassword,
        provisioner: provisionerPassword,
        app: appPassword,
        contentAdmin: contentAdminPassword,
        indexer: indexerPassword,
        questions: questionsPassword,
        requests: requestsPassword,
        forms: formsPassword,
        retention: retentionPassword,
        notifier: notifierPassword,
        notices: noticesPassword,
        suggestions: suggestionsPassword,
        accessLog: accessLogPassword,
      };
      const client = createUserClient(rootUrl, name, {
        username: expected[user].user,
        password: password[user],
      });
      extraClients.push(client);
      return assertConnectedAs(client.db(name), expected[user]);
    },
    connectAdmin() {
      const client = createUserClient(rootUrl, name, {
        username: userNames.admin,
        password: adminPassword,
      });
      extraClients.push(client);
      return assertConnectedAs(client.db(name), expected.admin);
    },
    async drop() {
      provisionerClients.delete(name);
      await Promise.all(
        [
          appClient,
          peopleAdminClient,
          provisionerClient,
          adminClient,
          contentAdminClient,
          indexerClient,
          questionsClient,
          requestsClient,
          formsClient,
          retentionClient,
          notifierClient,
          noticesClient,
          suggestionsClient,
          accessLogClient,
          ...extraClients,
        ].map((client) => client.close()),
      );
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

/**
 * Inserts a membership as root. A `permissions` list in the fixture is moved where grants live:
 * through the provisioner's own grant when the membership can hold one (an active hr member whose
 * person is current), so
 * the fixture is a state the command line can produce; otherwise by a raw write (rawGrant).
 */
export async function insertMembership(root: Db, membership: Document): Promise<void> {
  const { permissions, ...stored } = membership;
  await root.collection<Document>(collections.memberships).insertOne(stored);
  if (!Array.isArray(permissions) || !permissions.includes("people.manage")) return;
  const client = provisionerClients.get(root.databaseName);
  const person = await root.collection<Document>(collections.people).findOne({
    _id: stored.personId,
    employmentStatus: { $ne: "terminated" },
    anonymisedAt: { $exists: false },
  });
  if (client && person && stored.role === "hr" && stored.status === "active") {
    await createProvisioner({ client, database: root.databaseName }).grant(String(stored._id));
  } else {
    await rawGrant(root, String(stored._id));
  }
}

/**
 * Writes a people.manage grant directly, as root. Only for states the provisioner refuses on
 * purpose, which tests must still build: a dormant grant on a demoted or disabled membership, a
 * leaver's grant, a grant for a membership with no person (the guard tests), or one left over
 * from before migration 4.
 */
export async function rawGrant(root: Db, userId: string): Promise<void> {
  const now = new Date();
  await root.collection<Document>(collections.permissions).updateOne(
    { _id: userId as never },
    {
      $set: { grants: ["people.manage"], updatedAt: now },
      $setOnInsert: { grantedAt: now, version: 1 },
    },
    { upsert: true },
  );
}

/**
 * Trusts an account's authenticators as the application does: through the provisioner's
 * trustFactors, which checks the membership is hr, bumps the version and writes the audit event in
 * one transaction. Only a database without the provisioner user (one built from
 * a partial list of migrations) falls back to the root writer below, since there is no provisioner
 * to call; every other state the tests need is one the provisioner accepts.
 */
export async function trustFactorsFor(
  root: Db,
  userId: string,
  factorIds: string[],
  options?: { resetAt?: Date | null },
): Promise<void> {
  const client = provisionerClients.get(root.databaseName);
  if (client) {
    await createProvisioner({ client, database: root.databaseName }).trustFactors(
      userId,
      factorIds,
      options,
    );
    return;
  }
  await writeFactorTrust(root, userId, {
    trustedFactorIds: factorIds,
    ...(options?.resetAt ? { resetAt: options.resetAt } : {}),
  });
}

/**
 * Writes the trust registry directly, as root: the factor ids the app trusts for an account and,
 * optionally, the time of its last authenticator reset. For tests only, and only for what the
 * provisioner refuses on purpose (an entry for an account that is not hr, or ids it would not
 * take); in the application only the people service and the provisioner write this collection
 * (a scan keeps it so).
 */
export async function writeFactorTrust(
  root: Db,
  userId: string,
  trust: { trustedFactorIds: string[]; resetAt?: Date },
): Promise<void> {
  // The entry becomes exactly `trust`: a resetAt left out is cleared, and the version moves on
  // every write, as the application's writers will do.
  await root.collection<Document>(collections.factorTrust).updateOne(
    { _id: userId as never },
    {
      $set: {
        trustedFactorIds: trust.trustedFactorIds,
        ...(trust.resetAt ? { resetAt: trust.resetAt } : {}),
        updatedAt: new Date(),
      },
      ...(trust.resetAt ? {} : { $unset: { resetAt: "" } }),
      $inc: { version: 1 },
    },
    { upsert: true },
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
