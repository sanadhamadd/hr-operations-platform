import { ObjectId } from "mongodb";

import { maxFindManyLimit, type OrgGuardId, type Tx } from "./transaction";

/*
 * The organisation's rules, shared by every privileged writer: the people service and the
 * command-line provisioner. Nothing here imports an alias or a server-only module, so the command
 * line can load it under plain Node.
 */

export class PeopleServiceError extends Error {
  constructor(
    readonly code:
      | "not_authorized"
      | "self_change"
      | "invalid_reference"
      | "invalid_input"
      | "conflict"
      | "not_found"
      | "last_people_manager"
      | "reports_need_manager"
      | "busy"
      | "revoke_first"
      | "root_change"
      | "account_pending"
      | "ban_pending"
      | "auth_failed",
    message: string,
    /** The operation's request id, as its audit events record it, when it has one. */
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "PeopleServiceError";
  }
}

export const fail = (code: PeopleServiceError["code"], message: string): never => {
  throw new PeopleServiceError(code, message);
};

// Ids arrive as plain strings of one exact shape and are converted here. Anything else, such as a
// query operator object, is refused before it can reach a filter and select the wrong document.
export const objectIdPattern = /^[0-9a-f]{24}$/;
export const userIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function toObjectId(value: unknown, what: string): ObjectId {
  if (typeof value !== "string" || !objectIdPattern.test(value)) {
    return fail("invalid_input", `${what} must be a 24-character lowercase hexadecimal id.`);
  }
  return new ObjectId(value);
}

export type Actor = { personId: ObjectId; authUserId: string; role: "hr" };

/** The command line, which acts for no person; every change it makes is audited as kind "cli". */
export type CliActor = { readonly kind: "cli" };
export const cliActor: CliActor = Object.freeze({ kind: "cli" });

/** The actor field of an audit event for a change made by `actor`. */
export function auditActor(actor: Actor | CliActor) {
  return "kind" in actor
    ? { kind: "cli" as const }
    : {
        kind: "person" as const,
        personId: actor.personId,
        authUserId: actor.authUserId,
        role: actor.role,
      };
}

/**
 * Whether the account holds people.manage. Grants live in their own collection, which only the
 * command-line provisioner writes; an empty or absent list is no grant. Read in the caller's
 * transaction, so it is part of the same snapshot as the membership it is checked with.
 */
export async function holdsPeopleManage(tx: Tx, userId: unknown): Promise<boolean> {
  const permission = await tx.permissions.findOne({ _id: userId });
  return Array.isArray(permission?.grants) && permission.grants.includes("people.manage");
}

export function sameId(a: unknown, b: unknown): boolean {
  return a != null && b != null && String(a) === String(b);
}

const touchedGuards = new WeakMap<Tx, Set<OrgGuardId>>();

/** Touches each guard at most once per transaction attempt, so one change counts once. */
export async function touchOnce(tx: Tx, names: OrgGuardId[]): Promise<void> {
  const touched = touchedGuards.get(tx) ?? new Set<OrgGuardId>();
  touchedGuards.set(tx, touched);
  const fresh = names.filter((name) => !touched.has(name));
  for (const name of fresh) touched.add(name);
  if (fresh.length > 0) await tx.touchGuards(fresh);
}

/** The deepest reporting chain the cycle check follows before refusing the change. */
const maxReportingDepth = 256;

export const currentPeople = {
  employmentStatus: { $ne: "terminated" },
  anonymisedAt: { $exists: false },
};

/** Counts current people without a manager, other than `excludeId`. */
export const countRoots = (tx: Tx, excludeId: unknown) =>
  tx.people.countDocuments({ _id: { $ne: excludeId }, managerId: null, ...currentPeople });

/**
 * Checks a change of `person`'s manager: no reporting cycle, and exactly one root (a current
 * person without a manager) in the organisation. Callers touch reportingLines in the same
 * transaction, so two concurrent changes cannot both pass on stale reads.
 */
export async function checkReportingLine(
  tx: Tx,
  person: Record<string, unknown>,
  managerId: ObjectId | null,
): Promise<void> {
  const isCurrent = person.employmentStatus !== "terminated" && !person.anonymisedAt;
  if (managerId === null) {
    if (person.managerId != null && isCurrent && (await countRoots(tx, person._id)) > 0) {
      fail("invalid_reference", "Only one person may have no manager, and one already has none.");
    }
    return;
  }

  let cursor: unknown = managerId;
  for (let step = 0; cursor != null; step += 1) {
    if (step >= maxReportingDepth) fail("invalid_reference", "The reporting chain is too deep.");
    if (sameId(cursor, person._id)) {
      fail("invalid_reference", "This would create a reporting cycle.");
    }
    const above = await tx.people.findOne({ _id: cursor }, { projection: { managerId: 1 } });
    cursor = above?.managerId ?? null;
  }

  if (person.managerId == null && isCurrent && (await countRoots(tx, person._id)) === 0) {
    fail("invalid_reference", "The organisation's only root changes through transferRoot.");
  }
}

/**
 * Checks a terminated person becoming current again: the organisation's rules apply to them as
 * if they were placed anew. Without a manager they would be a second root; with one, the manager
 * must be valid and the chain above must not lead back to them.
 */
export async function checkReturn(
  tx: Tx,
  person: Record<string, unknown>,
  managerId: ObjectId | null,
): Promise<void> {
  if (managerId === null) {
    if ((await countRoots(tx, person._id)) > 0) {
      fail("invalid_reference", "A returning person needs a manager: the organisation has a root.");
    }
    return;
  }
  await assertValidManager(tx, managerId);
  let cursor: unknown = managerId;
  for (let step = 0; cursor != null; step += 1) {
    if (step >= maxReportingDepth) fail("invalid_reference", "The reporting chain is too deep.");
    if (sameId(cursor, person._id))
      fail("invalid_reference", "This would create a reporting cycle.");
    cursor = (await tx.people.findOne({ _id: cursor }, { projection: { managerId: 1 } }))
      ?.managerId;
  }
}

export type Role = "employee" | "manager" | "hr";
export const roles: readonly string[] = ["employee", "manager", "hr"];

export type MembershipState = { role: Role; status: "active" | "disabled" };

/** A grant counts only while the membership is an active hr one. */
export const managesPeople = (membership: Partial<MembershipState> | null, granted: boolean) =>
  granted && membership?.role === "hr" && membership.status === "active";

/** Refuses to re-activate a membership whose person has left or been anonymised. */
export async function assertCurrentPerson(tx: Tx, personId: unknown): Promise<void> {
  const person = await tx.people.findOne({ _id: personId });
  if (!person || person.employmentStatus === "terminated" || person.anonymisedAt) {
    fail("invalid_input", "A membership can be active only for a current person.");
  }
}

/**
 * A person whose account holds people.manage can neither leave nor return while the grant stands:
 * a grant that outlived its holder's leaving would revive on a rehire without the command line
 * (Hunter T6a3 M1), as one outliving a demotion would (T6a2 M1). The grant is revoked first, which
 * the command line refuses for the last member who can manage people. The guard is touched, so a
 * concurrent grant to this account conflicts with the change and is counted on its retry.
 */
export async function assertHoldsNoGrant(tx: Tx, personId: unknown): Promise<void> {
  await touchOnce(tx, ["activePeopleManagers"]);
  const membership = await tx.memberships.findOne({ personId });
  if (!membership || !(await holdsPeopleManage(tx, membership._id))) return;
  fail(
    "revoke_first",
    "This person holds people.manage; revoke it with the command line first " +
      "(npm run auth:provision -- revoke <email>).",
  );
}

/**
 * People who can still manage people, other than `userId`: grant holders with an active hr
 * membership whose person is current. A holder who has left or been anonymised cannot sign in,
 * so they do not count (Hunter T6a2 M2). All three reads share the transaction's snapshot.
 */
export async function countOtherPeopleManagers(tx: Tx, userId: string): Promise<number> {
  const holders = await tx.permissions.findMany(
    { grants: "people.manage" },
    { limit: maxFindManyLimit, projection: { _id: 1 } },
  );
  const others = holders.map((holder) => holder._id).filter((id) => id !== userId);
  if (others.length === 0) return 0;
  const memberships = await tx.memberships.findMany(
    { _id: { $in: others }, role: "hr", status: "active" },
    { limit: maxFindManyLimit, projection: { personId: 1 } },
  );
  if (memberships.length === 0) return 0;
  return tx.people.countDocuments({
    _id: { $in: memberships.map((membership) => membership.personId) },
    ...currentPeople,
  });
}

/**
 * When a membership stops being able to manage (disabled, or demoted to employee), its person's
 * reports need a new manager. Self-changes are refused later by changeMembership.
 */
export async function leaveManagement(
  tx: Tx,
  actor: Actor | CliActor,
  membership: Record<string, unknown> | null,
  reassignTo: string | undefined,
  requestId: string,
): Promise<void> {
  if (membership?.status !== "active" || !["manager", "hr"].includes(String(membership.role))) {
    return;
  }
  const person = await tx.people.findOne({ _id: membership.personId });
  if (!person) return;
  await touchOnce(tx, ["reportingLines"]);
  await reassignReports(tx, actor, person, reassignTo, requestId, false);
}

/**
 * Moves `leaver`'s current direct reports to `reassignToInput` in the caller's transaction, with
 * one audit event each. Without a target the change is refused while there are reports. When
 * the organisation's root leaves the organisation (`leavesOrganisation`), the target also becomes
 * the root, so there is always exactly one; the root cannot leave without a target at all.
 */
export async function reassignReports(
  tx: Tx,
  actor: Actor | CliActor,
  leaver: Record<string, unknown>,
  reassignToInput: string | undefined,
  requestId: string,
  leavesOrganisation: boolean,
): Promise<void> {
  const reports = await tx.people.findMany(
    { managerId: leaver._id, ...currentPeople },
    { limit: maxFindManyLimit, projection: { _id: 1, version: 1 } },
  );
  // Only the organisation's single root needs a successor; with another current root present
  // (inconsistent data), leaving does not change who leads.
  const isRoot =
    leavesOrganisation && leaver.managerId == null && (await countRoots(tx, leaver._id)) === 0;
  if (reports.length === 0 && !isRoot) return;
  if (reassignToInput === undefined) {
    fail(
      "reports_need_manager",
      isRoot
        ? "The organisation's root can leave only by handing the root to someone else."
        : "Someone with direct reports needs a new manager for them first.",
    );
  }

  const target = toObjectId(reassignToInput, "reassignTo");
  if (sameId(target, leaver._id)) fail("invalid_reference", "Reports cannot move to the leaver.");
  await assertValidManager(tx, target);

  // A direct report may take the leaver's place: it moves up to the leaver's manager (or becomes
  // the root when the root leaves) and keeps its own reports, and the other reports move under
  // it. Anyone deeper below the leaver is refused, since that would close a reporting cycle.
  const promoted = reports.find((report) => sameId(report._id, target));
  if (promoted && leaver.managerId == null && !isRoot) {
    fail(
      "invalid_reference",
      "Transfer the root first; a report cannot replace a root that stays.",
    );
  }
  if (!promoted) {
    const moving = new Set(reports.map((report) => String(report._id)));
    for (let cursor: unknown = target, step = 0; cursor != null; step += 1) {
      if (step >= maxReportingDepth) fail("invalid_reference", "The reporting chain is too deep.");
      if (moving.has(String(cursor)) || sameId(cursor, leaver._id)) {
        fail("invalid_reference", "Reports cannot move to someone below the leaver.");
      }
      cursor = (await tx.people.findOne({ _id: cursor }, { projection: { managerId: 1 } }))
        ?.managerId;
    }
  }

  await touchOnce(tx, ["reportingLines"]);
  const now = new Date();
  const moves: [unknown, unknown, ObjectId | null][] = reports
    .filter((report) => report !== promoted)
    .map((report) => [report._id, report.version, target]);
  if (promoted) {
    moves.push([target, promoted.version, (leaver.managerId as ObjectId | null) ?? null]);
  } else if (isRoot) {
    const newRoot = await tx.people.findOne({ _id: target });
    moves.push([target, newRoot!.version, null]);
  }
  for (const [personId, version, managerId] of moves) {
    const before = await tx.people.findOne({ _id: personId }, { projection: { managerId: 1 } });
    const updated = await tx.people.updateOne(
      { _id: personId, version },
      { $set: { managerId, updatedAt: now }, $inc: { version: 1 } },
    );
    if (updated.matchedCount === 0) {
      fail("conflict", "A report was changed by someone else; reload and try again.");
    }
    await tx.auditEvents.insertOne({
      at: now,
      actor: auditActor(actor),
      action: "person.update",
      target: { type: "person", id: personId },
      before: { version, managerId: before?.managerId ?? null },
      after: { version: Number(version) + 1, managerId, changed: ["managerId"] },
      requestId,
    });
  }
}

export type EmploymentStatus = "active" | "on_leave" | "terminated";

/**
 * Reads a plain object's own data properties only. Inherited fields, getters and objects with a
 * custom prototype are refused, so what is checked is exactly what is written.
 */
export function ownData(input: unknown, what: string): Map<string, unknown> {
  const prototype = typeof input === "object" && input !== null && Object.getPrototypeOf(input);
  if (!prototype && prototype !== null) return fail("invalid_input", `${what} must be an object.`);
  if (prototype !== Object.prototype && prototype !== null) {
    return fail("invalid_input", `${what} must be a plain object.`);
  }
  const fields = new Map<string, unknown>();
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(input))) {
    if (!("value" in descriptor)) fail("invalid_input", `${what}.${key} must be a plain value.`);
    fields.set(key, descriptor.value);
  }
  if (Object.getOwnPropertySymbols(input as object).length > 0) {
    fail("invalid_input", `${what} must not have symbol keys.`);
  }
  return fields;
}

// JavaScript's $ without the m flag matches only at the very end, so a trailing newline is
// refused here as the database's validator refuses it.
const employeeNumberPattern = /^[A-Z0-9-]{3,20}$/;
/** Until the owner names the real domain (decisions.md, Q3), work email is example.com only. */
const workEmailPattern = /^[a-z0-9._+-]+@example\.com$/;

const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

/** A new person's fields, checked. */
export type NewPerson = {
  employeeNumber: string;
  workEmail: string;
  name: { given: string; family: string; preferred?: string };
  jobTitle: string;
  departmentId: ObjectId;
  locationId: ObjectId;
  startDate: Date;
  managerId: ObjectId | null;
  employmentStatus: EmploymentStatus;
};

const personFields = [
  "employeeNumber",
  "workEmail",
  "name",
  "jobTitle",
  "departmentId",
  "locationId",
  "startDate",
  "managerId",
  "employmentStatus",
];

/**
 * Checks a new person's fields for either writer, refusing any field it does not know. The command
 * line may place the organisation's first person as its root (`allowRoot`); the application always
 * names a manager. `statuses` are the employment statuses the caller may create a person in; the
 * first is the default.
 */
export function parsePersonInput(
  input: unknown,
  { allowRoot, statuses }: { allowRoot: boolean; statuses: readonly EmploymentStatus[] },
): NewPerson {
  const fields = ownData(input, "The person");
  const unknown = [...fields.keys()].filter((key) => !personFields.includes(key));
  if (unknown.length > 0) fail("invalid_input", `Unknown person fields: ${unknown.join(", ")}.`);
  const field = (key: string) => fields.get(key);

  const employeeNumber = field("employeeNumber");
  if (typeof employeeNumber !== "string" || !employeeNumberPattern.test(employeeNumber)) {
    fail("invalid_input", "The employee number must be 3 to 20 capital letters, digits or -.");
  }
  const workEmail = field("workEmail");
  if (typeof workEmail !== "string" || !workEmailPattern.test(workEmail)) {
    fail("invalid_input", "The work email must be a lowercase example.com address.");
  }
  const name = ownData(field("name"), "The name");
  const [given, family, preferred] = ["given", "family", "preferred"].map((key) => name.get(key));
  if (
    !isText(given, 100) ||
    !isText(family, 100) ||
    (preferred !== undefined && !isText(preferred, 100)) ||
    [...name.keys()].some((key) => !["given", "family", "preferred"].includes(key))
  ) {
    fail("invalid_input", "The name needs a given and a family name of at most 100 characters.");
  }
  const jobTitle = field("jobTitle");
  if (!isText(jobTitle, 120)) fail("invalid_input", "The job title must be 1 to 120 characters.");
  const startDate = field("startDate");
  if (!(startDate instanceof Date) || Number.isNaN(startDate.getTime())) {
    fail("invalid_input", "The start date must be a date.");
  }
  const managerId = field("managerId");
  if (managerId === null && !allowRoot) {
    fail("invalid_input", "A new person needs a manager.");
  }
  const status = fields.has("employmentStatus") ? field("employmentStatus") : statuses[0];
  if (!statuses.includes(status as EmploymentStatus)) {
    fail("invalid_input", `A new person's status must be ${statuses.join(" or ")}.`);
  }
  return {
    employeeNumber: employeeNumber as string,
    workEmail: workEmail as string,
    name: {
      given: given as string,
      family: family as string,
      ...(preferred === undefined ? {} : { preferred: preferred as string }),
    },
    jobTitle: jobTitle as string,
    departmentId: toObjectId(field("departmentId"), "departmentId"),
    locationId: toObjectId(field("locationId"), "locationId"),
    startDate: startDate as Date,
    managerId: managerId === null ? null : toObjectId(managerId, "managerId"),
    employmentStatus: status as EmploymentStatus,
  };
}

/**
 * Places and writes a new person for either writer, in the caller's transaction. Both guards are
 * touched before the manager is checked (Hunter T8b M1), so a concurrent termination, disabling,
 * demotion or reassignment of that manager conflicts with this change and one of the two is
 * retried on a fresh snapshot: a person is never created under a manager who has just stopped
 * being one. Returns the new id.
 */
export async function insertNewPerson(
  tx: Tx,
  actor: Actor | CliActor,
  person: NewPerson,
  requestId: string,
): Promise<ObjectId> {
  await touchOnce(tx, ["reportingLines", "activePeopleManagers"]);
  // The organisation is single-tenant, so existing in this database is the same-organisation check.
  if (!(await tx.departments.findOne({ _id: person.departmentId }))) {
    fail("invalid_reference", "No such department.");
  }
  if (!(await tx.locations.findOne({ _id: person.locationId }))) {
    fail("invalid_reference", "No such location.");
  }
  // A new person has no reports, so no cycle can pass through them: a valid manager, or the
  // single root.
  if (person.managerId === null) {
    if ((await countRoots(tx, null)) > 0) {
      fail("invalid_reference", "The organisation has a root; a new person needs a manager.");
    }
  } else {
    await assertValidManager(tx, person.managerId);
  }

  const now = new Date();
  const _id = new ObjectId();
  await tx.people.insertOne({ _id, ...person, createdAt: now, updatedAt: now, version: 1 });
  // Names, emails and titles are personal or free text, so the event records only ids, dates and
  // the status: one shape for both writers.
  await tx.auditEvents.insertOne({
    at: now,
    actor: auditActor(actor),
    action: "person.create",
    target: { type: "person", id: _id },
    before: null,
    after: {
      version: 1,
      departmentId: person.departmentId,
      locationId: person.locationId,
      startDate: person.startDate,
      employmentStatus: person.employmentStatus,
      managerId: person.managerId,
    },
    requestId,
  });
  return _id;
}

/** A manager is a current person whose membership is active with role manager or hr. */
export async function assertValidManager(tx: Tx, managerId: unknown): Promise<void> {
  const manager = await tx.people.findOne({ _id: managerId });
  if (!manager || manager.employmentStatus === "terminated" || manager.anonymisedAt) {
    fail("invalid_reference", "The manager must be a current person.");
  }
  const membership = await tx.memberships.findOne({ personId: managerId });
  if (membership?.status !== "active" || !["manager", "hr"].includes(membership.role)) {
    fail("invalid_reference", "The manager must have an active manager or HR membership.");
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
