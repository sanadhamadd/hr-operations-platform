import { randomUUID } from "node:crypto";

import { ObjectId, type MongoClient } from "mongodb";

import type { Viewer } from "@/lib/auth/access";
import { supabaseAuthAdmin, type AuthAdmin } from "@/lib/auth/admin";

import { readDataConfig } from "../config";
import { createMongoClient, errorCodes, isServerError } from "../connection";
import {
  assertCurrentPerson,
  auditActor,
  assertHoldsNoGrant,
  assertValidManager,
  checkReportingLine,
  checkReturn,
  countOtherPeopleManagers,
  currentPeople,
  countRoots,
  fail,
  holdsPeopleManage,
  insertNewPerson,
  leaveManagement,
  managesPeople,
  ownData,
  parsePersonInput,
  PeopleServiceError,
  reassignReports,
  roles,
  sameId,
  toObjectId,
  touchOnce,
  userIdPattern,
  type Actor,
  type EmploymentStatus,
  type MembershipState,
  type Role,
} from "./rules";
import { inTransaction, TransactionTimeLimit, type PeopleTx, type Tx } from "./transaction";

export { PeopleServiceError, type EmploymentStatus, type Role };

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

function assertUserId(value: unknown): string {
  if (typeof value !== "string" || !userIdPattern.test(value)) {
    return fail("not_authorized", "The acting user id is not a valid account id.");
  }
  return value;
}

export function actingUser(viewer: Pick<Viewer, "userId">): ActingUser {
  return Object.freeze({ authUserId: assertUserId(viewer.userId) }) as ActingUser;
}

/** The person fields HR may change, as received. Anything else in the input is refused. */
export type PersonChanges = {
  name?: { given: string; family: string; preferred?: string };
  jobTitle?: string;
  departmentId?: string;
  locationId?: string;
  startDate?: Date;
  employmentStatus?: EmploymentStatus;
  /** The last working day; null removes it. Only a terminated person has one. */
  leftOn?: Date | null;
  managerId?: string | null;
};

/** The checked changes, built fresh from the input's own data properties. */
type ParsedChanges = {
  name?: { given: string; family: string; preferred?: string };
  jobTitle?: string;
  departmentId?: ObjectId;
  locationId?: ObjectId;
  startDate?: Date;
  employmentStatus?: EmploymentStatus;
  leftOn?: Date | null;
  managerId?: ObjectId | null;
};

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

const isDate = (value: unknown): value is Date =>
  value instanceof Date && !Number.isNaN(value.getTime());

function parseName(value: unknown): ParsedChanges["name"] {
  const fields = ownData(value, "name");
  const name: Record<string, string> = {};
  for (const [key, part] of fields) {
    if (!["given", "family", "preferred"].includes(key) || typeof part !== "string") {
      fail("invalid_input", `name.${key} is not allowed.`);
    }
    name[key] = part as string;
  }
  return name as ParsedChanges["name"];
}

function parseChanges(input: unknown): ParsedChanges {
  const fields = ownData(input, "Changes");
  if (fields.size === 0) fail("invalid_input", "Nothing to change.");

  const parsed: ParsedChanges = {};
  for (const [field, value] of fields) {
    switch (field) {
      case "name":
        parsed.name = parseName(value);
        break;
      case "jobTitle":
        if (typeof value !== "string") fail("invalid_input", "jobTitle must be text.");
        parsed.jobTitle = value as string;
        break;
      case "departmentId":
        parsed.departmentId = toObjectId(value, "departmentId");
        break;
      case "locationId":
        parsed.locationId = toObjectId(value, "locationId");
        break;
      case "managerId":
        parsed.managerId = value === null ? null : toObjectId(value, "managerId");
        break;
      case "startDate":
        if (!isDate(value)) fail("invalid_input", "startDate must be a date.");
        parsed.startDate = value as Date;
        break;
      case "leftOn":
        if (value !== null && !isDate(value))
          fail("invalid_input", "leftOn must be a date or null.");
        parsed.leftOn = value as Date | null;
        break;
      case "employmentStatus":
        if (!["active", "on_leave", "terminated"].includes(value as string)) {
          fail("invalid_input", "employmentStatus is not a known status.");
        }
        parsed.employmentStatus = value as EmploymentStatus;
        break;
      default:
        fail("invalid_input", `${field} cannot be changed here.`);
    }
  }
  return parsed;
}

const has = (changes: ParsedChanges, field: keyof ParsedChanges) => Object.hasOwn(changes, field);

/**
 * Loads the acting user's own records in the transaction and refuses anyone who may not manage
 * people: no active HR membership with people.manage, or no current person record.
 */
async function loadActor(tx: Tx, user: ActingUser): Promise<Actor> {
  const authUserId = assertUserId(user?.authUserId);
  const membership = await tx.memberships.findOne({ _id: authUserId });
  const allowed =
    membership?.status === "active" &&
    membership.role === "hr" &&
    (await holdsPeopleManage(tx, authUserId));
  if (!membership || !allowed) {
    return fail("not_authorized", "Only active HR members who manage people may do this.");
  }
  const person = await tx.people.findOne({ _id: membership.personId });
  if (!person || person.anonymisedAt || person.employmentStatus === "terminated") {
    return fail("not_authorized", "The acting user has no current person record.");
  }
  return { personId: person._id, authUserId, role: "hr" };
}

/**
 * For a change that ends someone's place as a manager: terminating them, disabling their
 * membership or demoting them to employee. Their current direct reports move to `reassignTo` in
 * the same transaction; without it the change is refused while they have reports.
 */
export type LeaveOptions = { reassignTo?: string };

/**
 * How a change may touch employment status. employmentStatus and leftOn
 * are refused unless `statusChange` is given, so only the status actions (terminate, return,
 * leave) change status. Each names the statuses the person may be in now (`from`) and the
 * statuses the change may leave them in (`to`); both are checked inside the transaction, so a
 * call made for one kind of change never makes another, whatever the changes it carries say.
 */
export type StatusChange = {
  from: readonly EmploymentStatus[];
  to: readonly EmploymentStatus[];
};
export type StatusOptions = { statusChange?: StatusChange };

/** The statuses a termination starts from and ends in. */
const terminateChange: StatusChange = { from: ["active", "on_leave"], to: ["terminated"] };

/** A caller's own request id, for example its log line's; one is made when it is absent. */
export type RequestOptions = { requestId?: string };

/** A new person, as HR enters them. The application always names a manager. */
export type NewPersonInput = {
  employeeNumber: string;
  workEmail: string;
  name: { given: string; family: string; preferred?: string };
  jobTitle: string;
  departmentId: string;
  locationId: string;
  startDate: Date;
  managerId: string;
  employmentStatus?: "active" | "on_leave";
};

export type PeopleService = {
  /**
   * Adds a person under a current manager, active or on leave. A duplicate employee number or
   * work email fails with "conflict", naming the field only.
   */
  createPerson(
    user: ActingUser,
    input: NewPersonInput,
    options?: { requestId?: string },
  ): Promise<{ personId: string; version: number; requestId: string }>;
  /**
   * Changes one person, identified by their id as a hexadecimal string. Fails with "conflict"
   * when the person changed since `expectedVersion` was read, so a stale form never overwrites a
   * newer change. Returns the new version.
   */
  updatePerson(
    user: ActingUser,
    personId: string,
    expectedVersion: number,
    changes: PersonChanges,
    options?: { requestId?: string } & LeaveOptions & StatusOptions,
  ): Promise<{ version: number }>;
  /**
   * Changes a membership's role. A people.manage grant counts only while the role is hr. The
   * application never promotes to hr: that role, like the grant, comes from the command line.
   */
  setRole(
    user: ActingUser,
    userId: string,
    expectedVersion: number,
    role: Role,
    options?: LeaveOptions,
  ): Promise<{ version: number }>;
  /*
   * invite, disable, enable and terminate reach Supabase as well as the database. Each records
   * what it is about to do before any external call, returns its request id, and gives that id to
   * every PeopleServiceError it raises, so a log line and the audit trail can be matched.
   */
  /**
   * Invites a person who has no account yet: a membership.invite_requested event, the Supabase
   * invitation, then the membership. The role is employee or manager; hr comes from the command
   * line.
   */
  invite(
    user: ActingUser,
    personId: string,
    role: Role,
    options?: RequestOptions,
  ): Promise<{ userId: string; requestId: string }>;
  /**
   * Disables the membership, which ends access on the next request, then bans the account and
   * ends its sessions.
   */
  disable(
    user: ActingUser,
    userId: string,
    expectedVersion: number,
    options?: LeaveOptions & RequestOptions,
  ): Promise<{ version: number; requestId: string }>;
  /**
   * A membership.enable_requested event, then the ban is lifted, then the membership is
   * re-activated. A disabled hr membership may be enabled again: its role was granted by the
   * command line, and enabling does not change it.
   */
  enable(
    user: ActingUser,
    userId: string,
    expectedVersion: number,
    options?: RequestOptions,
  ): Promise<{ version: number; requestId: string }>;
  /**
   * Ends a person's employment: status, leaving date and the hand-over of their reports, and, if
   * they have an active membership, its disabling, all in one transaction under one request id.
   * After it commits the account is banned and its sessions ended, so a leaver keeps no session.
   */
  terminate(
    user: ActingUser,
    personId: string,
    expectedVersion: number,
    options: { leftOn: Date } & LeaveOptions & RequestOptions,
  ): Promise<{ version: number; requestId: string }>;
  /**
   * Makes another person the organisation's root in one change: the new root loses their manager
   * and the current root reports to them, so there is never no root or two. It is the only way the
   * root changes hands; terminating the root is refused until it has.
   */
  transferRoot(
    user: ActingUser,
    toPersonId: string,
    versions: { currentRoot: number; newRoot: number },
  ): Promise<void>;
  /**
   * Uses the password expiry with deadline `expiresAt` that an authenticator reset recorded for an
   * account, by inserting its use record. Returns true when this call used it; false when the
   * deadline has passed or the use was already recorded. The record's unique _id is the
   * compare-and-set: of two concurrent calls with the same values, exactly one gets true. The
   * people service never touches the trust registry itself. It checks no actor and reads no
   * registry, so it trusts its caller for the account and the deadline: its only caller is the
   * password-expiry access module, which passes what the signed-in session read for its own
   * account, and a scan (factor-trust.test.ts) keeps that module its only importer.
   */
  usePasswordExpiry(authUserId: string, expiresAt: Date): Promise<boolean>;

  /**
   * Spends the enrolment grant `grantId` for the account by inserting its use record, naming the
   * authenticator enrolled with it. True when this call spent it; false when the grant already had
   * a use: the record's _id is the grant's, so of two concurrent calls exactly one gets true. Like
   * usePasswordExpiry it checks no actor and reads no grant; its only caller is the enrolment access
   * module, which checked the grant for the signed-in session's own account first.
   */
  spendEnrolmentGrant(authUserId: string, grantId: ObjectId, factorId: string): Promise<boolean>;

  /**
   * Audits that an active HR member verified the authenticator enrolled with a grant. It records
   * the factor, the grant and the grant's reason, never a code or secret. Its only caller is the
   * enrolment access module, which checked the member's use record first.
   */
  recordFactorEnrolled(
    authUserId: string,
    enrolled: { grantId: string; factorId: string; reason: string },
  ): Promise<void>;
};

function accountId(value: unknown): string {
  if (typeof value !== "string" || !userIdPattern.test(value)) {
    return fail("invalid_input", "The account id must be a lowercase UUID.");
  }
  return value;
}

/** Refuses role hr from the application: it comes from the command line, next to people.manage. */
function assertAppRole(role: unknown): asserts role is Role {
  if (!roles.includes(role as string)) fail("invalid_input", "Unknown role.");
  if (role === "hr") {
    fail("not_authorized", "The hr role is given from the command line only.");
  }
}

const statuses: readonly string[] = ["active", "on_leave", "terminated"];

const isStatusList = (value: unknown): value is readonly EmploymentStatus[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((status) => statuses.includes(status as string));

/** The status change a call names, as read from its own data properties, or undefined. */
function parseStatusChange(value: unknown): StatusChange | undefined {
  if (value === undefined) return undefined;
  const fields = ownData(value, "statusChange");
  const from = fields.get("from");
  const to = fields.get("to");
  if (fields.size !== 2 || !isStatusList(from) || !isStatusList(to)) {
    fail("invalid_input", "statusChange names the statuses it starts from and ends in.");
  }
  return { from: [...(from as EmploymentStatus[])], to: [...(to as EmploymentStatus[])] };
}

/** A request id joins one operation's audit events; it is checked so the validator never sees it. */
function parseRequestId(value: unknown): string {
  if (value === undefined) return randomUUID();
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,100}$/.test(value)) {
    return fail("invalid_input", "requestId must be 1 to 100 letters, digits or . _ : -.");
  }
  return value;
}

/** The field a duplicate-key error names, and never the value that collided. */
function duplicateField(error: unknown): string {
  const keys = Object.keys((error as { keyPattern?: object }).keyPattern ?? {});
  const known = ["employeeNumber", "workEmail", "authUserId", "personId"];
  return keys.find((key) => known.includes(key)) ?? "value";
}

function checkVersion(expectedVersion: number): void {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    fail("invalid_input", "expectedVersion must be a positive integer.");
  }
}

/** The people admin database user, as setup.ts creates it; a data test keeps the two equal. */
export const peopleAdminUser = "hr-people-admin";

/**
 * Points where a concurrency test can pause a membership change, to force two transactions to
 * overlap in a known order. Production code never passes them.
 */
export type ConcurrencyTestHooks = {
  /** At the start of every attempt of a membership change's transaction. */
  attempt?: () => void;
  /** After the target membership has been read, before the guard is touched. */
  beforeGuard?: () => Promise<void>;
  /** After the guard is touched and the remaining members are counted. */
  afterGuard?: () => Promise<void>;
};

/**
 * Applies one membership change in the caller's transaction. Any change to a membership that
 * manages people touches the activePeopleManagers guard, so two such changes conflict and the
 * retried one counts again; the last active member who manages people cannot stop doing so.
 */
async function changeMembership(
  tx: Tx,
  actor: Actor,
  userId: string,
  expectedVersion: number,
  change: Partial<MembershipState>,
  action: string,
  requestId: string,
  hooks: ConcurrencyTestHooks = {},
): Promise<{ version: number; unchanged: boolean }> {
  if (userId === actor.authUserId) {
    fail("self_change", "HR members cannot change their own membership.");
  }
  const membership = (await tx.memberships.findOne({ _id: userId })) as
    (MembershipState & { version: number }) | null;
  if (!membership) return fail("not_found", "No such membership.");

  const next: MembershipState = {
    role: change.role ?? membership.role,
    status: change.status ?? membership.status,
  };
  const unchanged = next.role === membership.role && next.status === membership.status;
  if (unchanged) return { version: membership.version, unchanged: true };

  if (next.status === "active" && membership.status !== "active") {
    await assertCurrentPerson(tx, (membership as { personId?: unknown }).personId);
  }

  const granted = await holdsPeopleManage(tx, userId);
  // A grant only the command line may change must not lapse and later revive through the app:
  // demoting or disabling its holder would leave a dormant grant that a promotion or re-enable
  // would bring back without the command line.
  if (granted && (next.role !== "hr" || next.status !== "active")) {
    fail(
      "revoke_first",
      "This member holds people.manage; revoke it with the command line first " +
        "(npm run auth:provision -- revoke <email>).",
    );
  }
  await hooks.beforeGuard?.();
  if (managesPeople(membership, granted) || managesPeople(next, granted)) {
    await touchOnce(tx, ["activePeopleManagers"]);
  }
  if (managesPeople(membership, granted) && !managesPeople(next, granted)) {
    if ((await countOtherPeopleManagers(tx, userId)) < 1) {
      fail("last_people_manager", "The last member who manages people must stay.");
    }
  }
  await hooks.afterGuard?.();

  const updated = await tx.memberships.updateOne(
    { _id: userId, version: expectedVersion },
    { $set: { ...next, updatedAt: new Date() }, $inc: { version: 1 } },
  );
  if (updated.matchedCount === 0) {
    fail("conflict", "The membership was changed by someone else; reload and try again.");
  }
  await tx.auditEvents.insertOne(
    membershipEvent(
      requestId,
      actor,
      action,
      userId,
      { ...pick(membership), version: expectedVersion },
      {
        ...next,
        version: expectedVersion + 1,
      },
    ),
  );
  return { version: expectedVersion + 1, unchanged: false };
}

const pick = ({ role, status }: MembershipState) => ({ role, status });

function membershipEvent(
  requestId: string,
  actor: Actor,
  action: string,
  userId: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
) {
  return {
    at: new Date(),
    actor: {
      kind: "person",
      personId: actor.personId,
      authUserId: actor.authUserId,
      role: actor.role,
    },
    action,
    target: { type: "membership", id: userId },
    before,
    after,
    requestId,
  };
}

/**
 * Refuses a client that is not authenticated as the people admin user of `database`.
 * The driver authenticates exactly as these credentials or not at all, so checking them at
 * start-up proves which user every operation runs as. The message names no URL or credential.
 */
function assertPeopleAdminClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== peopleAdminUser || credentials.source !== database) {
    throw new Error("The people service must connect as the people admin user of its database.");
  }
}

type ServiceDependencies = {
  client: MongoClient;
  database: string;
  auth?: AuthAdmin;
  /** How long one change may take, retries included; past it the caller gets "busy". */
  transactionTimeLimitMs?: number;
};

/** The people service over the given people admin connection. */
export function createPeopleService(dependencies: ServiceDependencies): PeopleService {
  return buildPeopleService(dependencies, {});
}

/**
 * The same service with pause points for concurrency tests. It refuses to run outside the test
 * runner, and a scan in people-service.test.ts allows no application file to name it.
 */
export function createPeopleServiceWithTestHooks(
  dependencies: ServiceDependencies,
  testHooks: ConcurrencyTestHooks,
): PeopleService {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("Test hooks are available only under the test runner.");
  }
  return buildPeopleService(dependencies, testHooks);
}

function buildPeopleService(
  { client, database, auth = supabaseAuthAdmin(), transactionTimeLimitMs }: ServiceDependencies,
  testHooks: ConcurrencyTestHooks,
): PeopleService {
  assertPeopleAdminClient(client, database);

  /**
   * Runs one transaction, reporting a validator rejection as invalid input. A write also touches
   * activePeopleManagers: the actor's authority was read from the snapshot, and a concurrent
   * revoke, demotion or disabling of the actor touches the same guard, so one of the two is
   * retried and the retry sees the actor's current authority. Privileged writes are therefore
   * serialised, which suits the organisation's size.
   */
  async function transact<T>(work: (tx: PeopleTx) => Promise<T>, write = true): Promise<T> {
    try {
      return await inTransaction(
        client,
        database,
        async (tx) => {
          const result = await work(tx);
          // Every write ends with this touch. The request service's manager-step decisions touch
          // this guard and reportingLines, so a decision and any people change can't both commit
          // on one snapshot: a manager's reassignment, termination, disable or demotion also
          // touches reportingLines (the last two through leaveManagement), and this touch covers
          // every write besides. A test in people-writes-guard.test.ts fails if a write skips it.
          if (write) await touchOnce(tx, ["activePeopleManagers"]);
          return result;
        },
        transactionTimeLimitMs === undefined ? {} : { timeLimitMs: transactionTimeLimitMs },
      );
    } catch (error) {
      if (isServerError(error, errorCodes.documentValidationFailure)) {
        fail("invalid_input", "The change does not match the record's rules.");
      }
      if (isServerError(error, errorCodes.duplicateKey)) {
        fail("conflict", `Another record already has this ${duplicateField(error)}.`);
      }
      // Too much contention to finish in time: nothing was written, and trying again may work.
      if (error instanceof TransactionTimeLimit) {
        fail("busy", "The organisation is busy with other changes; try again shortly.");
      }
      throw error;
    }
  }

  /**
   * Applies one checked change to a person in the caller's transaction: the status, reference and
   * reporting-line rules, the hand-over of a leaver's reports, the versioned write and its event.
   */
  async function changePerson(
    tx: Tx,
    actor: Actor,
    personId: ObjectId,
    expectedVersion: number,
    changes: ParsedChanges,
    {
      statusChange,
      reassignTo,
      requestId,
    }: { statusChange?: StatusChange; reassignTo?: string; requestId: string },
  ): Promise<{ version: number }> {
    const person = await tx.people.findOne({ _id: personId });
    if (!person) return fail("not_found", "No such person.");
    if (person.anonymisedAt) {
      return fail("invalid_input", "An anonymised record cannot be changed.");
    }
    if (statusChange && !statusChange.from.includes(person.employmentStatus as EmploymentStatus)) {
      fail("conflict", "The person's employment status has changed; reload and try again.");
    }

    if (
      sameId(person._id, actor.personId) &&
      (has(changes, "managerId") || has(changes, "departmentId"))
    ) {
      fail("self_change", "HR members cannot change their own manager or department.");
    }

    await checkReferences(tx, personId, changes);

    const status = changes.employmentStatus ?? person.employmentStatus;
    // The status the change leaves the person in must be one its kind owns, so a call made for
    // one kind of change never makes another.
    if (statusChange && !statusChange.to.includes(status as EmploymentStatus)) {
      fail("invalid_input", "This change cannot leave the person in that employment status.");
    }
    const leftOn: Date | null | undefined = has(changes, "leftOn") ? changes.leftOn : person.leftOn;
    const clearLeftOn =
      status !== "terminated" && person.leftOn !== undefined && !has(changes, "leftOn");
    if (status === "terminated" && !leftOn) {
      fail("invalid_input", "A terminated person needs a leaving date.");
    }
    if (status !== "terminated" && leftOn && !clearLeftOn) {
      fail("invalid_input", "Only a terminated person can have a leaving date.");
    }
    const startDate: Date = changes.startDate ?? person.startDate;
    if (status === "terminated" && leftOn && leftOn < startDate) {
      fail("invalid_input", "The leaving date cannot be before the start date.");
    }

    const managerChanges =
      has(changes, "managerId") && !sameId(changes.managerId, person.managerId);
    const leaving = person.employmentStatus !== "terminated" && status === "terminated";
    const returning = person.employmentStatus === "terminated" && status !== "terminated";
    if (leaving && sameId(person._id, actor.personId)) {
      fail("self_change", "HR members cannot terminate their own employment.");
    }
    // The root hands over first, through transferRoot (behind fresh proof in the
    // application), then leaves as anyone else does. touchOnce below orders this against a
    // concurrent transfer.
    if (leaving && person.managerId == null) {
      await touchOnce(tx, ["reportingLines"]);
      if ((await countRoots(tx, person._id)) === 0) {
        fail(
          "root_change",
          "The organisation's root cannot leave; make someone else the root with " +
            "transferRoot first.",
        );
      }
    }
    if (leaving || returning) await assertHoldsNoGrant(tx, person._id);
    if (returning) {
      const managerId = has(changes, "managerId") ? changes.managerId : person.managerId;
      await checkReturn(tx, person, (managerId as ObjectId | null | undefined) ?? null);
    } else if (managerChanges) {
      await checkReportingLine(tx, person, changes.managerId ?? null);
    }
    await testHooks.beforeGuard?.();
    if (managerChanges || leaving || returning) {
      await touchOnce(tx, ["reportingLines"]);
      await testHooks.afterGuard?.();
    }
    if (leaving) {
      await reassignReports(tx, actor, person, reassignTo, requestId, true);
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

    await tx.auditEvents.insertOne(
      auditEvent(actor, person, changes, clearLeftOn, expectedVersion, requestId),
    );
    return { version: expectedVersion + 1 };
  }

  /** Gives a PeopleServiceError raised by `work` the operation's request id. */
  async function withRequestId<T>(requestId: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof PeopleServiceError && error.requestId === undefined) {
        throw new PeopleServiceError(error.code, error.message, requestId);
      }
      throw error;
    }
  }

  /**
   * Bans the account, then ends its sessions, after the membership change has committed. Both are
   * always attempted, and every failure is reported together: the membership is already disabled,
   * so access is refused on the next request whatever happens here.
   */
  async function endAccess(userId: string, requestId: string): Promise<void> {
    const failed: string[] = [];
    await auth.ban(userId).catch(() => failed.push("the sign-in ban"));
    await auth.endSessions(userId).catch(() => failed.push("ending the sessions"));
    if (failed.length > 0) {
      throw new PeopleServiceError(
        "ban_pending",
        `Access is already refused, but ${failed.join(" and ")} failed; finish with ` +
          "npm run auth:provision -- disable <email>.",
        requestId,
      );
    }
  }

  return {
    async usePasswordExpiry(userIdInput, expiresAt) {
      const userId = accountId(userIdInput);
      if (!isDate(expiresAt)) {
        return fail("invalid_input", "The password expiry is not valid.");
      }
      const now = new Date();
      if (expiresAt.getTime() <= now.getTime()) return false;
      try {
        // No guard is touched: the unique _id alone decides, and the insert changes nothing else.
        await transact((tx) => tx.recordPasswordExpiryUse(userId, expiresAt, now), false);
        return true;
      } catch (error) {
        // The one insert in the transaction is the use record, so a conflict means already used.
        if (error instanceof PeopleServiceError && error.code === "conflict") return false;
        throw error;
      }
    },

    async spendEnrolmentGrant(userIdInput, grantId, factorIdInput) {
      const authUserId = accountId(userIdInput);
      const factorId = accountId(factorIdInput);
      if (!(grantId instanceof ObjectId)) return fail("invalid_input", "The grant is not valid.");
      try {
        // No guard is touched: the unique _id alone decides, and the insert changes nothing else.
        const use = { _id: grantId, authUserId, factorId, usedAt: new Date() };
        await transact((tx) => tx.recordEnrolmentGrantUse(use), false);
        return true;
      } catch (error) {
        // The one insert in the transaction is the use record, so a conflict means already used.
        if (error instanceof PeopleServiceError && error.code === "conflict") return false;
        throw error;
      }
    },

    async recordFactorEnrolled(userIdInput, { grantId, factorId, reason }) {
      const authUserId = accountId(userIdInput);
      await transact(async (tx) => {
        const membership = await tx.memberships.findOne({ _id: authUserId });
        if (membership?.status !== "active" || membership.role !== "hr") {
          return fail("not_authorized", "Only an active HR member enrols an authenticator.");
        }
        const person = await tx.people.findOne({ _id: membership.personId });
        if (!person || person.anonymisedAt || person.employmentStatus === "terminated") {
          return fail("not_authorized", "The member has no current person record.");
        }
        const actor = { personId: person._id as ObjectId, authUserId, role: "hr" as const };
        await tx.auditEvents.insertOne({
          at: new Date(),
          actor: auditActor(actor),
          action: "factor.enrolled",
          target: { type: "membership", id: authUserId },
          before: null,
          after: {
            factorId: accountId(factorId),
            grantId: String(grantId),
            reason: String(reason),
          },
          requestId: randomUUID(),
        });
      });
    },

    async createPerson(user, input, options = {}) {
      const person = parsePersonInput(input, {
        allowRoot: false,
        statuses: ["active", "on_leave"],
      });
      const requestId = parseRequestId(options.requestId);
      const personId = await transact(async (tx) => {
        testHooks.attempt?.();
        const actor = await loadActor(tx, user);
        await testHooks.beforeGuard?.();
        return insertNewPerson(tx, actor, person, requestId);
      });
      return { personId: String(personId), version: 1, requestId };
    },

    async updatePerson(user, personIdInput, expectedVersion, input, options = {}) {
      const personId = toObjectId(personIdInput, "personId");
      const changes = parseChanges(input);
      if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
        fail("invalid_input", "expectedVersion must be a positive integer.");
      }
      const statusChange = parseStatusChange(options.statusChange);
      if ((has(changes, "employmentStatus") || has(changes, "leftOn")) && !statusChange) {
        fail("invalid_input", "Employment status changes only through its own actions.");
      }
      const requestId = parseRequestId(options.requestId);

      return transact(async (tx) => {
        testHooks.attempt?.();
        const actor = await loadActor(tx, user);
        return changePerson(tx, actor, personId, expectedVersion, changes, {
          statusChange,
          reassignTo: options.reassignTo,
          requestId,
        });
      });
    },

    async setRole(user, userIdInput, expectedVersion, role, options = {}) {
      const userId = accountId(userIdInput);
      checkVersion(expectedVersion);
      assertAppRole(role);
      return transact(async (tx) => {
        testHooks.attempt?.();
        const actor = await loadActor(tx, user);
        const before = role === "employee" ? await tx.memberships.findOne({ _id: userId }) : null;
        const requestId = randomUUID();
        const result = await changeMembership(
          tx,
          actor,
          userId,
          expectedVersion,
          { role },
          "membership.role",
          requestId,
          testHooks,
        );
        if (result.unchanged) fail("invalid_input", "The membership already has this role.");
        // The reports are handed over after the membership change, using its state from before.
        await leaveManagement(tx, actor, before, options.reassignTo, requestId);
        return { version: result.version };
      });
    },

    async invite(user, personIdInput, role, options = {}) {
      const personId = toObjectId(personIdInput, "personId");
      assertAppRole(role);
      // Every event of this invitation, the request first, shares one request id.
      const requestId = parseRequestId(options.requestId);

      return withRequestId(requestId, async () => {
        // Checked first, so an unauthorized or invalid request never sends an email. The request
        // is recorded in the same transaction, before the email, so the audit trail names whoever
        // asked even if what follows fails.
        const { email, version } = await transact(async (tx) => {
          const actor = await loadActor(tx, user);
          const person = await tx.people.findOne({ _id: personId });
          if (!person) return fail("not_found", "No such person.");
          if (
            person.anonymisedAt ||
            person.employmentStatus === "terminated" ||
            !person.workEmail
          ) {
            return fail("invalid_input", "Only a current person can be invited.");
          }
          if (person.authUserId) {
            return fail("invalid_input", "This person already has an account.");
          }
          // A membership for this person means an earlier invitation got as far as the database:
          // refuse before a second invitation is sent.
          if (await tx.memberships.findOne({ personId })) {
            return fail("invalid_input", "This person already has a membership.");
          }
          await tx.auditEvents.insertOne({
            ...membershipEvent(requestId, actor, "membership.invite_requested", "", null, {
              role,
            }),
            target: { type: "person", id: personId },
          });
          return { email: String(person.workEmail), version: Number(person.version) };
        });

        let userId: string;
        try {
          userId = await auth.inviteByEmail(email);
        } catch {
          return fail("auth_failed", "The invitation could not be sent; no account was made.");
        }
        userId = accountId(userId);

        // The account exists from here on. If the membership is not written, the account has no
        // membership and every request refuses it; the error says so for reconciliation.
        try {
          await transact(async (tx) => {
            const actor = await loadActor(tx, user);
            const now = new Date();
            const membership = { role, status: "active" as const };
            await tx.memberships.insertOne({
              _id: userId,
              personId,
              ...membership,
              createdAt: now,
              updatedAt: now,
              version: 1,
            });
            const linked = await tx.people.updateOne(
              { _id: personId, version, authUserId: { $exists: false } },
              { $set: { authUserId: userId, updatedAt: now }, $inc: { version: 1 } },
            );
            if (linked.matchedCount === 0)
              fail("conflict", "The person changed during the invitation.");
            await tx.auditEvents.insertOne(
              membershipEvent(requestId, actor, "membership.create", userId, null, {
                ...membership,
                version: 1,
              }),
            );
            await tx.auditEvents.insertOne({
              ...membershipEvent(
                requestId,
                actor,
                "person.update",
                userId,
                { version },
                {
                  version: version + 1,
                  authUserId: userId,
                  changed: ["authUserId"],
                },
              ),
              target: { type: "person", id: personId },
            });
          });
        } catch (error) {
          throw new PeopleServiceError(
            "account_pending",
            `The account was invited but has no membership, so it cannot sign in (${
              error instanceof PeopleServiceError ? error.code : "database error"
            }); find the request id in the audit trail and reconcile from the command line.`,
            requestId,
          );
        }
        return { userId, requestId };
      });
    },

    async disable(user, userIdInput, expectedVersion, options = {}) {
      const userId = accountId(userIdInput);
      checkVersion(expectedVersion);
      // The membership event and any report moves are one operation with one request id.
      const requestId = parseRequestId(options.requestId);
      return withRequestId(requestId, async () => {
        // The membership first: access ends on the next request even if the ban below fails.
        const result = await transact(async (tx) => {
          const actor = await loadActor(tx, user);
          const before = await tx.memberships.findOne({ _id: userId });
          const changed = await changeMembership(
            tx,
            actor,
            userId,
            expectedVersion,
            { status: "disabled" },
            "membership.status",
            requestId,
          );
          // The reports are handed over after the membership change, using its state from before.
          if (!changed.unchanged) {
            await leaveManagement(tx, actor, before, options.reassignTo, requestId);
          }
          return changed;
        });
        // Also when the membership was already disabled, so disabling again finishes a ban that
        // failed.
        await endAccess(userId, requestId);
        return { version: result.version, requestId };
      });
    },

    async enable(user, userIdInput, expectedVersion, options = {}) {
      const userId = accountId(userIdInput);
      checkVersion(expectedVersion);
      const requestId = parseRequestId(options.requestId);
      return withRequestId(requestId, async () => {
        await transact(async (tx) => {
          const actor = await loadActor(tx, user);
          if (userId === user.authUserId)
            fail("self_change", "HR members cannot change their own membership.");
          const membership = await tx.memberships.findOne({ _id: userId });
          if (!membership) return fail("not_found", "No such membership.");
          // Checked before the ban is lifted, so a stale request never unbans anyone.
          if (membership.version !== expectedVersion) {
            fail("conflict", "The membership was changed by someone else; reload and try again.");
          }
          if (membership.status === "disabled") await assertCurrentPerson(tx, membership.personId);
          // Recorded before the unban, so the audit trail names whoever asked even if the
          // membership change below never happens.
          await tx.auditEvents.insertOne(
            membershipEvent(
              requestId,
              actor,
              "membership.enable_requested",
              userId,
              { status: membership.status, version: expectedVersion },
              { status: "active" },
            ),
          );
        });
        // The ban is lifted first: if the membership change then fails, the account is unbanned
        // but still disabled, and every request still refuses it.
        try {
          await auth.unban(userId);
        } catch {
          fail("auth_failed", "The ban could not be lifted; the membership was not changed.");
        }
        const result = await transact(async (tx) => {
          const actor = await loadActor(tx, user);
          return changeMembership(
            tx,
            actor,
            userId,
            expectedVersion,
            { status: "active" },
            "membership.status",
            requestId,
          );
        });
        return { version: result.version, requestId };
      });
    },

    async terminate(user, personIdInput, expectedVersion, options) {
      const personId = toObjectId(personIdInput, "personId");
      checkVersion(expectedVersion);
      const changes = parseChanges({ employmentStatus: "terminated", leftOn: options?.leftOn });
      const requestId = parseRequestId(options?.requestId);
      return withRequestId(requestId, async () => {
        const { version, account } = await transact(async (tx) => {
          testHooks.attempt?.();
          const actor = await loadActor(tx, user);
          // The leaving branch hands the reports over, once, with one event per report; the
          // membership change below therefore skips leaveManagement.
          const changed = await changePerson(tx, actor, personId, expectedVersion, changes, {
            statusChange: terminateChange,
            reassignTo: options?.reassignTo,
            requestId,
          });
          const membership = await tx.memberships.findOne({ personId });
          if (!membership) return { version: changed.version, account: null };
          // The version is the one read here, in this transaction, so a concurrent membership
          // change makes this transaction retry rather than fail on a stale version.
          if (membership.status === "active") {
            await changeMembership(
              tx,
              actor,
              String(membership._id),
              Number(membership.version),
              { status: "disabled" },
              "membership.status",
              requestId,
            );
          }
          return { version: changed.version, account: String(membership._id) };
        });
        if (account) await endAccess(account, requestId);
        return { version, requestId };
      });
    },

    async transferRoot(user, toPersonIdInput, versions) {
      const newRootId = toObjectId(toPersonIdInput, "toPersonId");
      checkVersion(versions?.currentRoot);
      checkVersion(versions?.newRoot);
      const requestId = randomUUID();
      await transact(async (tx) => {
        const actor = await loadActor(tx, user);
        const roots = await tx.people.findMany({ managerId: null, ...currentPeople }, { limit: 2 });
        if (roots.length !== 1)
          fail("invalid_reference", "The organisation must have exactly one root.");
        const [currentRoot] = roots;
        if (sameId(currentRoot._id, newRootId))
          fail("invalid_input", "This person is already the root.");
        if (sameId(currentRoot._id, actor.personId) || sameId(newRootId, actor.personId)) {
          fail("self_change", "HR members cannot change their own manager.");
        }
        await assertValidManager(tx, newRootId);
        const newRoot = await tx.people.findOne({ _id: newRootId });

        await touchOnce(tx, ["reportingLines"]);
        const now = new Date();
        const moves: [Record<string, unknown>, ObjectId | null, number][] = [
          [newRoot!, null, versions.newRoot],
          [currentRoot, newRootId, versions.currentRoot],
        ];
        for (const [person, managerId, version] of moves) {
          const updated = await tx.people.updateOne(
            { _id: person._id, version },
            { $set: { managerId, updatedAt: now }, $inc: { version: 1 } },
          );
          if (updated.matchedCount === 0) {
            fail("conflict", "A person was changed by someone else; reload and try again.");
          }
          await tx.auditEvents.insertOne({
            at: now,
            actor: {
              kind: "person",
              personId: actor.personId,
              authUserId: actor.authUserId,
              role: actor.role,
            },
            action: "person.update",
            target: { type: "person", id: person._id },
            before: { version, managerId: person.managerId ?? null },
            after: { version: version + 1, managerId, changed: ["managerId"] },
            requestId,
          });
        }
      });
    },
  };
}

async function checkReferences(tx: Tx, personId: ObjectId, changes: ParsedChanges): Promise<void> {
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
    await assertValidManager(tx, changes.managerId);
  }
}

function auditEvent(
  actor: Actor,
  person: Record<string, unknown>,
  changes: ParsedChanges,
  clearedLeftOn: boolean,
  version: number,
  requestId: string,
) {
  const before: Record<string, unknown> = { version };
  const after: Record<string, unknown> = { version: version + 1 };
  const fields = Object.keys(changes).concat(clearedLeftOn ? ["leftOn"] : []);
  for (const field of fields) {
    if (!auditedValues.has(field)) continue;
    before[field] = person[field] ?? null;
    after[field] =
      field === "leftOn" && clearedLeftOn ? null : (changes[field as keyof ParsedChanges] ?? null);
  }
  after.changed = fields.sort();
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

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
