import { randomUUID } from "node:crypto";

import type { MongoClient, ObjectId } from "mongodb";

import type { Viewer } from "@/lib/auth/access";

import { readDataConfig } from "../config";
import { createMongoClient, errorCodes, isServerError } from "../connection";
import { inTransaction, type Tx } from "./transaction";

/*
 * The privileged writer of people records, and the only module that reads
 * MONGODB_PEOPLE_ADMIN_URL. Access modules authorize the viewer for the HR area first; this module
 * checks again, inside each transaction, that the acting user may manage people.
 */

declare const actingUserBrand: unique symbol;

/**
 * The user an operation acts for. Only actingUser() makes one, from the viewer that the session
 * verified, so an operation's actor can never come from request input.
 */
export type ActingUser = { readonly authUserId: string; readonly [actingUserBrand]: true };

export function actingUser(viewer: Pick<Viewer, "userId">): ActingUser {
  return Object.freeze({ authUserId: viewer.userId }) as ActingUser;
}

export class PeopleServiceError extends Error {
  constructor(
    readonly code:
      | "not_authorized"
      | "self_change"
      | "invalid_reference"
      | "invalid_input"
      | "conflict"
      | "not_found",
    message: string,
  ) {
    super(message);
    this.name = "PeopleServiceError";
  }
}

const fail = (code: PeopleServiceError["code"], message: string): never => {
  throw new PeopleServiceError(code, message);
};

export type EmploymentStatus = "active" | "on_leave" | "terminated";

/** The person fields HR may change. Anything else in the input is refused. */
export type PersonChanges = {
  name?: { given: string; family: string; preferred?: string };
  jobTitle?: string;
  departmentId?: ObjectId;
  locationId?: ObjectId;
  startDate?: Date;
  employmentStatus?: EmploymentStatus;
  /** The last working day; null removes it. Only a terminated person has one. */
  leftOn?: Date | null;
  managerId?: ObjectId | null;
};

const changeableFields = [
  "name",
  "jobTitle",
  "departmentId",
  "locationId",
  "startDate",
  "employmentStatus",
  "leftOn",
  "managerId",
] as const;

/**
 * Fields whose values audit events record. Names and job titles are personal or free text, so for
 * them an event records only that they changed; work email is never changeable here at all.
 */
const auditedValues = new Set([
  "departmentId",
  "locationId",
  "startDate",
  "employmentStatus",
  "leftOn",
  "managerId",
]);

const isObjectId = (value: unknown) =>
  typeof value === "object" &&
  value !== null &&
  (value as { _bsontype?: string })._bsontype === "ObjectId";
const isDate = (value: unknown) => value instanceof Date && !Number.isNaN(value.getTime());

function parseChanges(input: unknown): PersonChanges {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return fail("invalid_input", "Changes must be an object.");
  }
  const entries = Object.entries(input);
  if (entries.length === 0) fail("invalid_input", "Nothing to change.");
  for (const [field, value] of entries) {
    if (!(changeableFields as readonly string[]).includes(field)) {
      fail("invalid_input", `${field} cannot be changed here.`);
    }
    const valid =
      field === "departmentId" || field === "locationId"
        ? isObjectId(value)
        : field === "managerId"
          ? value === null || isObjectId(value)
          : field === "startDate"
            ? isDate(value)
            : field === "leftOn"
              ? value === null || isDate(value)
              : field === "employmentStatus"
                ? ["active", "on_leave", "terminated"].includes(value as string)
                : field === "jobTitle"
                  ? typeof value === "string"
                  : typeof value === "object" && value !== null;
    if (!valid) fail("invalid_input", `${field} has the wrong type.`);
  }
  return input as PersonChanges;
}

type Actor = { personId: ObjectId; authUserId: string; role: "hr" };

/** Loads the acting user's own records in the transaction and refuses anyone who may not manage people. */
async function loadActor(tx: Tx, user: ActingUser): Promise<Actor> {
  const membership = await tx.memberships.findOne({ _id: user.authUserId });
  const allowed =
    membership?.status === "active" &&
    membership.role === "hr" &&
    Array.isArray(membership.permissions) &&
    membership.permissions.includes("people.manage");
  if (!membership || !allowed) {
    return fail("not_authorized", "Only active HR members who manage people may do this.");
  }
  const person = await tx.people.findOne({ _id: membership.personId });
  if (!person || person.anonymisedAt)
    return fail("not_authorized", "The acting user has no person record.");
  return { personId: person._id, authUserId: user.authUserId, role: "hr" };
}

function sameId(a: unknown, b: unknown): boolean {
  return a != null && b != null && String(a) === String(b);
}

export type PeopleService = {
  /**
   * Changes one person. Fails with "conflict" when the person changed since `expectedVersion` was
   * read, so a stale form never overwrites a newer change. Returns the new version.
   */
  updatePerson(
    user: ActingUser,
    personId: ObjectId,
    expectedVersion: number,
    changes: PersonChanges,
    options?: { requestId?: string },
  ): Promise<{ version: number }>;
};

export function createPeopleService({
  client,
  database,
}: {
  client: MongoClient;
  database: string;
}): PeopleService {
  return {
    async updatePerson(user, personId, expectedVersion, input, options = {}) {
      const changes = parseChanges(input);
      if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
        fail("invalid_input", "expectedVersion must be a positive integer.");
      }
      const requestId = options.requestId ?? randomUUID();

      try {
        return await inTransaction(client, database, async (tx) => {
          const actor = await loadActor(tx, user);
          const person = await tx.people.findOne({ _id: personId });
          if (!person) return fail("not_found", "No such person.");
          if (person.anonymisedAt)
            return fail("invalid_input", "An anonymised record cannot be changed.");

          const ownRecord = sameId(person._id, actor.personId);
          if (ownRecord && ("managerId" in changes || "departmentId" in changes)) {
            fail("self_change", "HR members cannot change their own manager or department.");
          }

          await checkReferences(tx, person._id, changes);

          const status = changes.employmentStatus ?? person.employmentStatus;
          const leftOn = "leftOn" in changes ? changes.leftOn : person.leftOn;
          const clearLeftOn =
            status !== "terminated" && person.leftOn !== undefined && !("leftOn" in changes);
          if (status === "terminated" && !leftOn) {
            fail("invalid_input", "A terminated person needs a leaving date.");
          }
          if (status !== "terminated" && leftOn && !clearLeftOn) {
            fail("invalid_input", "Only a terminated person can have a leaving date.");
          }

          const set: Record<string, unknown> = { updatedAt: new Date() };
          const unset: Record<string, ""> = {};
          for (const [field, value] of Object.entries(changes)) {
            if (field === "leftOn" && value === null) unset.leftOn = "";
            else set[field] = value;
          }
          if (clearLeftOn) unset.leftOn = "";

          const updated = await tx.people.updateOne(
            { _id: personId, version: expectedVersion },
            {
              $set: set,
              $inc: { version: 1 },
              ...(Object.keys(unset).length ? { $unset: unset } : {}),
            },
          );
          if (updated.matchedCount === 0) {
            fail("conflict", "The person was changed by someone else; reload and try again.");
          }

          if ("managerId" in changes && !sameId(changes.managerId, person.managerId)) {
            // Reporting lines are an organisation-wide rule: touching their guard makes concurrent
            // manager changes conflict. The cycle and single-root checks are added with the manager
            // rules (T3b), inside this same transaction.
            await tx.touchGuards(["reportingLines"]);
          }

          await tx.auditEvents.insertOne(
            auditEvent(actor, person, changes, clearLeftOn, expectedVersion, requestId),
          );
          return { version: expectedVersion + 1 };
        });
      } catch (error) {
        if (isServerError(error, errorCodes.documentValidationFailure)) {
          fail("invalid_input", "The change does not match the person record's rules.");
        }
        throw error;
      }
    },
  };
}

async function checkReferences(tx: Tx, personId: ObjectId, changes: PersonChanges): Promise<void> {
  // The organisation is single-tenant, so existing in this database is the same-organisation check.
  if (changes.departmentId && !(await tx.departments.findOne({ _id: changes.departmentId }))) {
    fail("invalid_reference", "No such department.");
  }
  if (changes.locationId && !(await tx.locations.findOne({ _id: changes.locationId }))) {
    fail("invalid_reference", "No such location.");
  }
  if (changes.managerId) {
    if (sameId(changes.managerId, personId))
      fail("invalid_reference", "Nobody can manage themself.");
    const manager = await tx.people.findOne({ _id: changes.managerId });
    if (!manager || manager.employmentStatus === "terminated" || manager.anonymisedAt) {
      fail("invalid_reference", "The manager must be a current person.");
    }
  }
}

function auditEvent(
  actor: Actor,
  person: Record<string, unknown>,
  changes: PersonChanges,
  clearedLeftOn: boolean,
  version: number,
  requestId: string,
) {
  const before: Record<string, unknown> = { version };
  const after: Record<string, unknown> = { version: version + 1 };
  const changed: string[] = [];
  const fields = Object.keys(changes).concat(clearedLeftOn ? ["leftOn"] : []);
  for (const field of fields) {
    changed.push(field);
    if (!auditedValues.has(field)) continue;
    before[field] = person[field] ?? null;
    after[field] =
      field === "leftOn" && clearedLeftOn ? null : (changes[field as keyof PersonChanges] ?? null);
  }
  after.changed = changed.sort();
  return {
    at: new Date(),
    actor: {
      kind: "person",
      personId: actor.personId,
      authUserId: actor.authUserId,
      role: actor.role,
    },
    action: "person.update",
    target: { type: "person", id: person._id },
    before,
    after,
    requestId,
  };
}

let shared: PeopleService | undefined;

/**
 * The service over the people admin user's connection, created once per process. The URL is
 * checked like every other MongoDB URL, so a remote host without verified TLS is refused here.
 */
export function peopleService(
  env: Record<string, string | undefined> = process.env,
): PeopleService {
  if (!shared) {
    if (!env.MONGODB_PEOPLE_ADMIN_URL) throw new Error("MONGODB_PEOPLE_ADMIN_URL must be set.");
    const { url, database } = readDataConfig({
      MONGODB_URL: env.MONGODB_PEOPLE_ADMIN_URL,
      MONGODB_DATABASE: env.MONGODB_DATABASE,
    });
    shared = createPeopleService({ client: createMongoClient(url), database });
  }
  return shared;
}
