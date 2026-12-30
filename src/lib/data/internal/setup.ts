import { collections } from "./collections";
import { isValidDatabaseName } from "./config";
import { createMongoClient, createUserClient, type Db } from "./connection";
import { applyMigrations, migrations as allMigrations, type Migration } from "./migrations";
import {
  adminRole,
  appRole,
  contentAdminRole,
  ensureRoles,
  indexerRole,
  ensureUsers,
  peopleAdminRole,
  provisionerRole,
  questionsRole,
  requestsRole,
  formPublisherRole,
  retentionRole,
  notifierRole,
  noticesRole,
  suggestionsRole,
  accessLogRole,
  roleSpecs,
} from "./security/roles";

export const userNames = {
  app: "hr-app",
  peopleAdmin: "hr-people-admin",
  admin: "hr-admin",
  provisioner: "hr-provisioner",
  contentAdmin: "hr-content-admin",
  indexer: "hr-indexer",
  questions: "hr-questions",
  requests: "hr-requests",
  forms: "hr-forms",
  retention: "hr-retention",
  notifier: "hr-notifier",
  notices: "hr-notices",
  suggestions: "hr-suggestions",
  accessLog: "hr-access-log",
} as const;

export type SetupOptions = {
  /** A connection string with credentials allowed to manage users and roles. Used only here. */
  rootUrl: string;
  database: string;
  appPassword: string;
  peopleAdminPassword: string;
  adminPassword: string;
  /** The command-line provisioner's password. */
  provisionerPassword: string;
  /** The content service's password, for policies and FAQs. */
  contentAdminPassword: string;
  /** The indexer's password, for the searchable chunks. */
  indexerPassword: string;
  /** The question service's password, for questions asked and their groups. */
  questionsPassword: string;
  /** The request service's password, for drafts and requests. */
  requestsPassword: string;
  /** The form publisher command's password, the only writer of forms. */
  formsPassword: string;
  /** The retention command's password, which dates answers and notes for deletion. */
  retentionPassword: string;
  /** The notifier's password, which follows the outboxes and writes notices. */
  notifierPassword: string;
  /** The notification service's password, which marks notices read. */
  noticesPassword: string;
  /** The suggestion service's password, which adds FAQ suggestions and withdrawals. */
  suggestionsPassword: string;
  /** The access log's password, which adds entries and nothing else. */
  accessLogPassword: string;
  migrations?: readonly Migration[];
};

const passwordFields = [
  "appPassword",
  "peopleAdminPassword",
  "adminPassword",
  "provisionerPassword",
  "contentAdminPassword",
  "indexerPassword",
  "questionsPassword",
  "requestsPassword",
  "formsPassword",
  "retentionPassword",
  "notifierPassword",
  "noticesPassword",
  "suggestionsPassword",
  "accessLogPassword",
] as const;

/** The databases the test suites create for one run, the only ones dropTestDatabase removes. */
export const testDatabasePattern = /^hr_(integration_[0-9a-f]{8}|setup_[0-9]{1,10})$/;

/**
 * Drops one test suite's database with its users and roles. Refuses any name
 * that is not a per-run test database, so it can never remove a developer's data.
 */
export async function dropTestDatabase(rootUrl: string, database: string): Promise<void> {
  if (!testDatabasePattern.test(database)) {
    throw new Error("Only a test suite's per-run database can be dropped this way.");
  }
  const root = createMongoClient(rootUrl);
  try {
    const db = root.db(database);
    await db.dropDatabase();
    await db.command({ dropAllUsersFromDatabase: 1 });
    await db.command({ dropAllRolesFromDatabase: 1 });
  } finally {
    await root.close();
  }
}

/**
 * Prepares a database: creates or updates the custom roles and their users, then applies the
 * migrations connected as the migration user, so migrations run with no more than its role grants.
 */
export async function setUpDatabase(options: SetupOptions): Promise<{ applied: number[] }> {
  if (!isValidDatabaseName(options.database)) {
    throw new Error(`Invalid database name: ${options.database}`);
  }
  // Every user needs its own password, the provisioner's included.
  for (const key of passwordFields) {
    if (typeof options[key] !== "string" || options[key].length === 0) {
      throw new Error(`setUpDatabase needs ${key}.`);
    }
  }

  const root = createMongoClient(options.rootUrl);
  try {
    const db = root.db(options.database);
    await ensureRoles(db, roleSpecs);
    await ensureUsers(db, [
      { name: userNames.app, role: appRole.name, password: options.appPassword },
      {
        name: userNames.peopleAdmin,
        role: peopleAdminRole.name,
        password: options.peopleAdminPassword,
      },
      { name: userNames.admin, role: adminRole.name, password: options.adminPassword },
      {
        name: userNames.provisioner,
        role: provisionerRole.name,
        password: options.provisionerPassword,
      },
      {
        name: userNames.contentAdmin,
        role: contentAdminRole.name,
        password: options.contentAdminPassword,
      },
      { name: userNames.indexer, role: indexerRole.name, password: options.indexerPassword },
      {
        name: userNames.questions,
        role: questionsRole.name,
        password: options.questionsPassword,
      },
      { name: userNames.requests, role: requestsRole.name, password: options.requestsPassword },
      { name: userNames.forms, role: formPublisherRole.name, password: options.formsPassword },
      {
        name: userNames.retention,
        role: retentionRole.name,
        password: options.retentionPassword,
      },
      { name: userNames.notifier, role: notifierRole.name, password: options.notifierPassword },
      { name: userNames.notices, role: noticesRole.name, password: options.noticesPassword },
      {
        name: userNames.suggestions,
        role: suggestionsRole.name,
        password: options.suggestionsPassword,
      },
      { name: userNames.accessLog, role: accessLogRole.name, password: options.accessLogPassword },
    ]);
  } finally {
    await root.close();
  }

  const admin = createUserClient(options.rootUrl, options.database, {
    username: userNames.admin,
    password: options.adminPassword,
  });
  try {
    return await applyMigrations(admin.db(options.database), options.migrations ?? allMigrations);
  } finally {
    await admin.close();
  }
}

/*
 * The sweep: test databases left behind by runs that were killed before their teardown. It works
 * only on the developer's own container and only on the names the suites give their databases,
 * and it drops a database only when it can tell its age and that age is over a day. Every refusal
 * is decided before anything is dropped, and any doubt refuses.
 */

/** The data suites' databases (test_<file>_<8 hex>) and the integration suite's (hr_integration_<8 hex>). */
export const sweepDatabasePattern =
  /^(test_[a-z0-9_]{1,40}_[0-9a-f]{8}|hr_integration_[0-9a-f]{8})$/;
/** How old a test database must be before the sweep drops it. */
export const sweepMinimumAgeMs = 24 * 60 * 60 * 1000;

const localHosts = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Why the sweep must not connect with `rootUrl`, or null: the one host must be this machine's,
 * reached directly, never a replica set whose other members could be elsewhere.
 */
export function sweepUrlRefusal(rootUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rootUrl);
  } catch {
    return "the root URL cannot be read";
  }
  if (url.protocol !== "mongodb:") return "the root URL is not a plain mongodb:// URL";
  if (!localHosts.has(url.hostname.toLowerCase())) {
    return "the container is not on this machine (127.0.0.1, localhost or ::1)";
  }
  const options = new Map([...url.searchParams].map(([key, value]) => [key.toLowerCase(), value]));
  if (options.has("replicaset")) return "the root URL names a replica set";
  if (options.get("directconnection") !== "true") {
    return "the root URL does not set directConnection=true";
  }
  return null;
}

/** Why the sweep must not drop `name`, or null when it may. */
export function sweepRefusal(
  name: string,
  appliedAt: Date | null,
  now: Date,
): "not_a_test_database" | "unknown_age" | "too_recent" | null {
  if (!sweepDatabasePattern.test(name)) return "not_a_test_database";
  if (!(appliedAt instanceof Date) || Number.isNaN(appliedAt.getTime())) return "unknown_age";
  if (now.getTime() - appliedAt.getTime() <= sweepMinimumAgeMs) return "too_recent";
  return null;
}

export type SweptDatabase = {
  name: string;
  /** When its first migration was applied, or null when that cannot be read. */
  createdAt: Date | null;
  /** dropped (or would be, on a dry run), or why it is kept. */
  outcome: "dropped" | "would_drop" | "unknown_age" | "too_recent";
};

/**
 * Lists the test databases on the local container with their age and, with `drop`, drops each one
 * older than a day with its users and roles. Without `drop` nothing is changed. Refuses before
 * connecting unless `rootUrl` passes sweepUrlRefusal.
 */
export async function sweepTestDatabases(
  rootUrl: string,
  { drop = false, now = new Date() }: { drop?: boolean; now?: Date } = {},
): Promise<SweptDatabase[]> {
  const refused = sweepUrlRefusal(rootUrl);
  if (refused) throw new Error(`The sweep refused: ${refused}.`);
  const root = createMongoClient(rootUrl);
  try {
    const { databases } = await root.db("admin").admin().listDatabases({ nameOnly: true });
    const swept: SweptDatabase[] = [];
    for (const name of databases.map((database) => database.name).sort()) {
      if (!sweepDatabasePattern.test(name)) continue;
      const createdAt = await firstMigrationTime(root.db(name));
      const why = sweepRefusal(name, createdAt, now);
      if (why === "not_a_test_database") continue;
      if (why) {
        swept.push({ name, createdAt, outcome: why });
        continue;
      }
      if (drop) {
        const db = root.db(name);
        await db.dropDatabase();
        await db.command({ dropAllUsersFromDatabase: 1 });
        await db.command({ dropAllRolesFromDatabase: 1 });
      }
      swept.push({ name, createdAt, outcome: drop ? "dropped" : "would_drop" });
    }
    return swept;
  } finally {
    await root.close();
  }
}

/** The earliest appliedAt in a database's migration records, or null when there is none to read. */
async function firstMigrationTime(db: Db): Promise<Date | null> {
  try {
    const [first] = await db
      .collection(collections.schemaMigrations)
      .find({}, { projection: { appliedAt: 1 } })
      .sort({ appliedAt: 1 })
      .limit(1)
      .toArray();
    return first?.appliedAt instanceof Date ? first.appliedAt : null;
  } catch {
    return null;
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
