import { isValidDatabaseName } from "./config";
import { createMongoClient, createUserClient } from "./connection";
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

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
