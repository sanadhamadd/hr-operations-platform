import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { ensureCollection, ensureIndexes } from "./helpers";
import type { Migration } from "./types";

const code = { bsonType: "string", pattern: "^[A-Z0-9][A-Z0-9-]{1,19}$" };
const text = (maxLength: number) => ({ bsonType: "string", minLength: 1, maxLength });

/** Fields every mutable document carries; `version` supports optimistic concurrency. */
const tracked = {
  createdAt: { bsonType: "date" },
  updatedAt: { bsonType: "date" },
  version: { bsonType: "int", minimum: 1 },
};

function documentSchema(properties: Document, optional: string[] = []): Document {
  const all = { _id: { bsonType: "objectId" }, ...properties, ...tracked };
  return {
    bsonType: "object",
    additionalProperties: false,
    required: Object.keys(all).filter((field) => !optional.includes(field)),
    properties: all,
  };
}

const departmentSchema = documentSchema({
  code,
  name: text(120),
  // Reserved for nested departments. Null only in milestone 1; a later migration widens it.
  parentId: { bsonType: "null" },
});

const locationSchema = documentSchema({
  code,
  name: text(120),
  // The shape of an IANA zone name; the write path checks it against the runtime's zone list.
  timeZone: { bsonType: "string", pattern: "^(UTC|[A-Za-z]+(/[A-Za-z0-9_+-]+)+)$" },
});

/**
 * A validator cannot check references, so the write path (not this schema) ensures that
 * departmentId, locationId and managerId point to existing documents, that nobody manages
 * themself, and that reporting lines have no cycles.
 */
const personSchema = documentSchema(
  {
    employeeNumber: { bsonType: "string", pattern: "^[A-Z0-9-]{3,20}$" },
    name: {
      bsonType: "object",
      additionalProperties: false,
      required: ["given", "family"],
      properties: { given: text(100), family: text(100), preferred: text(100) },
    },
    // Synthetic addresses only, enforced in the database itself. Lowercase, as provisioning
    // normalises them, so the unique index needs no collation.
    workEmail: { bsonType: "string", pattern: "^[a-z0-9._+-]+@example\\.com$" },
    departmentId: { bsonType: "objectId" },
    locationId: { bsonType: "objectId" },
    jobTitle: text(120),
    startDate: { bsonType: "date" },
    employmentStatus: { enum: ["active", "on_leave", "terminated"] },
    managerId: { bsonType: ["objectId", "null"] },
    // Absent until the person has an account; never null, so the partial unique index below
    // cannot see two null values collide.
    authUserId: {
      bsonType: "string",
      pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    },
  },
  ["authUserId"],
);

export const peopleAndOrganisationMigration: Migration = {
  id: 2,
  name: "create people and organisation collections",
  async up(db: Db) {
    await ensureCollection(db, collections.departments, departmentSchema);
    await ensureIndexes(db.collection(collections.departments), [
      { name: "code_unique", key: { code: 1 }, unique: true },
    ]);

    await ensureCollection(db, collections.locations, locationSchema);
    await ensureIndexes(db.collection(collections.locations), [
      { name: "code_unique", key: { code: 1 }, unique: true },
    ]);

    await ensureCollection(db, collections.people, personSchema);
    await ensureIndexes(db.collection(collections.people), [
      { name: "workEmail_unique", key: { workEmail: 1 }, unique: true },
      { name: "employeeNumber_unique", key: { employeeNumber: 1 }, unique: true },
      {
        name: "authUserId_unique",
        key: { authUserId: 1 },
        unique: true,
        partialFilterExpression: { authUserId: { $exists: true } },
      },
      { name: "managerId_employmentStatus", key: { managerId: 1, employmentStatus: 1 } },
      { name: "departmentId_familyName", key: { departmentId: 1, "name.family": 1 } },
      { name: "locationId", key: { locationId: 1 } },
    ]);
  },
};
