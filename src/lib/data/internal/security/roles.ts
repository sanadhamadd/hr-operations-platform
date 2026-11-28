import type { Db } from "mongodb";

import { applicationCollections, collections } from "../collections";

/** The privilege actions this project grants. Anything not listed here is never granted. */
export type PrivilegeAction =
  | "find"
  | "insert"
  | "update"
  | "remove"
  | "createCollection"
  | "collMod"
  | "createIndex"
  | "dropIndex"
  | "listCollections"
  | "listIndexes";

/** Actions on one collection, or on the whole database when `collection` is null. */
export type Grant = { collection: string | null; actions: readonly PrivilegeAction[] };

/** A custom role: its own grants only, never inherited roles. */
export type RoleSpec = { name: string; grants: readonly Grant[] };

export type Privilege = { resource: { db: string; collection: string }; actions: string[] };

/**
 * The application role only reads people and organisation data: no writes, deletes, schema or
 * index changes, migration bookkeeping, example data or other databases. Writes to people go
 * through a separate privileged role; later roles (that writer, the change-stream worker, the
 * insert-only audit grant) are further entries here.
 */
export const appRole: RoleSpec = {
  name: "hrApp",
  grants: [collections.departments, collections.locations, collections.people].map(
    (collection): Grant => ({ collection, actions: ["find"] }),
  ),
};

/**
 * The migration role changes schema and indexes and keeps the migration records. It reads the
 * application collections, people included, only so that a tightened validator can be checked
 * against existing documents before it is kept; without that read a migration could leave invalid
 * documents behind unnoticed. It cannot write them, and it cannot manage users or roles.
 */
export const adminRole: RoleSpec = {
  name: "hrAdmin",
  grants: [
    {
      collection: null,
      actions: [
        "createCollection",
        "collMod",
        "createIndex",
        "dropIndex",
        "listCollections",
        "listIndexes",
      ],
    },
    { collection: collections.schemaMigrations, actions: ["find", "insert"] },
    {
      collection: collections.schemaMigrationLocks,
      actions: ["find", "insert", "update", "remove"],
    },
    ...applicationCollections.map((collection): Grant => ({ collection, actions: ["find"] })),
  ],
};

export const roleSpecs: readonly RoleSpec[] = [appRole, adminRole];

/** The privileges a role spec grants in `database`, in MongoDB's own format, sorted. */
export function privilegesFor(database: string, spec: RoleSpec): Privilege[] {
  return spec.grants
    .map((grant) => ({
      resource: { db: database, collection: grant.collection ?? "" },
      actions: [...grant.actions].sort(),
    }))
    .sort((a, b) => a.resource.collection.localeCompare(b.resource.collection));
}

/** Creates each role, or replaces an existing role's privileges exactly. */
export async function ensureRoles(db: Db, specs: readonly RoleSpec[]): Promise<void> {
  for (const spec of specs) {
    const privileges = privilegesFor(db.databaseName, spec);
    const info = await db.command({ rolesInfo: spec.name });
    const exists = (info.roles as unknown[]).length > 0;

    await db.command(
      exists
        ? { updateRole: spec.name, privileges, roles: [] }
        : { createRole: spec.name, privileges, roles: [] },
    );
  }
}

export type UserSpec = { name: string; role: string; password: string };

/** Creates each user with exactly one role, or resets an existing user's password and role. */
export async function ensureUsers(db: Db, users: readonly UserSpec[]): Promise<void> {
  for (const user of users) {
    const roles = [{ role: user.role, db: db.databaseName }];
    const info = await db.command({ usersInfo: user.name });
    const exists = (info.users as unknown[]).length > 0;

    await db.command(
      exists
        ? { updateUser: user.name, pwd: user.password, roles }
        : { createUser: user.name, pwd: user.password, roles },
    );
  }
}
