import { randomUUID } from "node:crypto";

import type { MongoClient } from "mongodb";

import { collections } from "../collections";
import { readDataConfig } from "../config";
import { createMongoClient, errorCodes, isServerError } from "../connection";
import {
  assertCurrentPerson,
  auditActor,
  cliActor,
  countOtherPeopleManagers,
  currentPeople,
  fail,
  holdsPeopleManage,
  insertNewPerson,
  leaveManagement,
  managesPeople,
  parsePersonInput,
  PeopleServiceError,
  roles,
  sameId,
  toObjectId,
  touchOnce,
  userIdPattern,
  type MembershipState,
  type Role,
} from "../privileged/rules";
import {
  collectionRules,
  inProvisionerTransaction,
  maxFindManyLimit,
  TransactionTimeLimit,
  type ProvisionerTx,
} from "../privileged/transaction";
import { issueEnrolmentGrant } from "../enrolment-grants";

/*
 * The command-line provisioner: the only writer of permissions, and the only module that reads
 * MONGODB_PROVISIONER_URL. It acts for no person, so every change is audited as kind "cli". Each
 * command is one transaction that re-reads what it depends on, applies the organisation's rules
 * from rules.ts and touches the same guards as the people service, so a command and a concurrent
 * change in the application cannot both pass on stale reads. It imports no alias and no
 * server-only module, so plain Node can load it through loader.ts.
 */

export { PeopleServiceError as ProvisioningError };

/** The provisioner database user, as setup.ts creates it; a data test keeps the two equal. */
export const provisionerUser = "hr-provisioner";

export type PersonInput = {
  employeeNumber: string;
  workEmail: string;
  name: { given: string; family: string; preferred?: string };
  jobTitle: string;
  departmentId: string;
  locationId: string;
  startDate: Date;
  /** null makes the person the organisation's root, which only the first person may be. */
  managerId: string | null;
};

export type MembershipInput = {
  /** Required when the account has no membership yet; otherwise it must match. */
  personId?: string;
  role?: Role;
  status?: MembershipState["status"];
  /** Where the person's direct reports move when the change ends their place as a manager. */
  reassignTo?: string;
};

export type Provisioner = {
  /** Creates a person if none has this employee number. An existing one is left unchanged. */
  ensurePerson(input: PersonInput): Promise<{ personId: string; created: boolean }>;
  /**
   * Creates or changes an account's membership, linking the person to the account. A new hr
   * membership comes with a provision grant, whose code is returned once as enrolmentCode.
   */
  setMembership(
    userId: string,
    input: MembershipInput,
  ): Promise<{ version: number; created: boolean; changed: boolean; enrolmentCode?: string }>;
  /** Grants people.manage to an active hr member whose person is current. */
  grant(userId: string): Promise<{ changed: boolean }>;
  /** Revokes people.manage, unless the account is the last one that can manage people. */
  revoke(userId: string): Promise<{ changed: boolean }>;
  /**
   * Moves grants left in memberships into permissions, one account per transaction. A grant
   * moves only for an active hr membership whose person is current; any other is dropped, so it
   * cannot revive later. Run it when migration 4 reports grants still in memberships, then
   * data:setup, then grant people.manage again to anyone who needs it: the dropped accounts are
   * returned so they can be reported.
   */
  movePermissions(): Promise<{ moved: number; dropped: string[] }>;
  /** Looks a person up by employee number or work email, for the command line's arguments. */
  findPerson(
    by: { employeeNumber: string } | { workEmail: string },
  ): Promise<{ personId: string; authUserId?: string } | null>;
  /** An account's membership, or null. */
  findMembership(userId: string): Promise<MembershipState | null>;
  /** A department's or location's id by its code, or null. */
  findCode(kind: "department" | "location", code: string): Promise<string | null>;
  /**
   * Re-checks an authenticator reset and records one step of it, in one transaction: the target
   * and the operator must be different accounts, both active hr members whose people are current.
   * The operator may be null only when the target is the sole such member; the reset is then
   * recorded as a bootstrap with operator "none". A disabled member, including one whose enable is
   * still in progress, is refused here, so a reset never races an enable.
   * "requested" is written before anything is removed and lists the factors found; in the same
   * transaction the account's trust registry entry is emptied and resetAt set, so from then on no
   * factor counts and no earlier token is accepted, even if the reset stops part way. With
   * expirePassword the entry also records passwordExpiresAt. "completed" records the outcome and
   * issues a reset grant, whose code is returned once. Both share the reset's request id, and
   * every run writes its own events.
   * The operator is named on the command line, so events record it as declared: attribution,
   * not proof.
   */
  authenticatorReset(
    targetUserId: string,
    operatorUserId: string | null,
    step:
      | {
          stage: "requested";
          requestId: string;
          factorIds: string[];
          /** Lets the member choose a new password from a reset link, once, within a day. */
          expirePassword?: boolean;
        }
      | { stage: "completed"; requestId: string; factorsRemoved: number },
  ): Promise<{ enrolmentCode?: string }>;
  /**
   * Issues a bootstrap grant to an active hr member who has no trusted authenticator, and returns
   * its code once. `verifiedFactorIds` are the member's verified factors as Auth lists them: one
   * of them in the registry is a trusted authenticator, and the grant is refused. A registry id
   * with no verified factor behind it counts for nothing. The operator may be null only when no
   * other active hr member exists; the grant is then issued by "none".
   */
  enrolmentGrant(
    targetUserId: string,
    operatorUserId: string | null,
    verifiedFactorIds: readonly string[],
  ): Promise<{ enrolmentCode: string }>;
  /**
   * Sets the authenticators the app trusts for an hr account, in one audited transaction: the
   * trusted ids become exactly these, and the version moves on every write. resetAt is kept when
   * left out, set when given a date, and cleared only by an explicit null, since clearing it
   * re-admits tokens issued before the last reset. The ids must be Supabase factor ids the caller
   * has seen verified; this records trust, it does not check the factors (a foreign id trusts
   * nothing, as the rule compares the account's own verified factors).
   */
  trustFactors(
    userId: string,
    factorIds: readonly string[],
    options?: { resetAt?: Date | null },
  ): Promise<{ version: number }>;
  /** What confirm-enrolment checks and shows, read in a transaction that writes nothing. */
  enrolmentContext(userId: string): Promise<EnrolmentContext>;
  /**
   * Adds one factor to an hr account's trusted ids after an operator confirmed it, in one audited
   * transaction. The entry must still be at `version` (null: none yet), so a reset or another
   * confirmation meanwhile is refused, and the newest grant and use are read again and must pass
   * `setupRefusal` for this factor. Ids already in the entry are kept (they have no verified
   * factor behind them, or the command would have refused); a full entry is refused. The operator
   * is checked as for the reset.
   */
  confirmEnrolment(
    targetUserId: string,
    operatorUserId: string | null,
    step: { factorId: string; factorCreatedAt: Date; version: number | null },
  ): Promise<{ bootstrap: boolean }>;
};

/** The registry entry, the newest grant and the newest use record, ignoring any dated ahead. */
export type EnrolmentContext = {
  trust: { version: number; trustedFactorIds: string[]; resetAt?: Date } | null;
  grant: {
    grantId: string;
    reason: string;
    issuedBy: string;
    createdAt: Date;
    allowedUntil: Date;
  } | null;
  use: { grantId: string; factorId: string; usedAt: Date } | null;
};

/** How long setup may take between Auth creating the factor and the use record, and the skew. */
const setupWindowMs = 2 * 60_000;
const clockAllowanceMs = 5_000;

/**
 * Why a factor was not set up through the app with the account's newest code, or null when it
 * was. Auth lets any signed-in session enrol a factor, so only a use record ties one to a code:
 * the newest grant must postdate the last reset (one from before it stays newest until the reset
 * completes), the newest use must name the factor and spend that grant, after the reset and inside
 * the grant's window (5 s of skew at its start), and Auth must have created the factor at most 2
 * minutes before the use (5 s after it, for clock skew).
 */
export function setupRefusal(context: EnrolmentContext, factorId: string, createdAt: Date) {
  const { trust, grant, use } = context;
  const resetAt = trust?.resetAt;
  if (!use || use.factorId !== factorId) return "no setup with a one-time code names it.";
  if (!grant || use.grantId !== grant.grantId)
    return "its setup used a code that is not the newest.";
  if (resetAt && !(grant.createdAt > resetAt)) return "the newest code predates the last reset.";
  if (resetAt && !(use.usedAt > resetAt)) return "its setup came before the last reset.";
  const used = use.usedAt.getTime();
  if (used < grant.createdAt.getTime() - clockAllowanceMs || used > grant.allowedUntil.getTime()) {
    return "its setup was not made while the code was valid.";
  }
  const lead = used - createdAt.getTime();
  if (lead > setupWindowMs || lead < -clockAllowanceMs)
    return "it was not created during that setup.";
  return null;
}

/** Pause points for concurrency tests, as in the people service. Production never passes them. */
export type ProvisionerTestHooks = {
  /** At the start of every attempt of a command's transaction. */
  attempt?: () => void;
  /** After the command's reads, before it touches activePeopleManagers. */
  beforeGuard?: () => Promise<void>;
  /** After the guard is touched and the remaining managers are counted. */
  afterGuard?: () => Promise<void>;
};

type Dependencies = {
  client: MongoClient;
  database: string;
  /** How long one command may take, retries included; past it the command fails with "busy". */
  transactionTimeLimitMs?: number;
};

/** As the registry's validator allows: a new authenticator beside the old one, never more. */
const maxTrustedFactors = 2;

/** How long a reset run with --expire-password lets the member choose a password from a link. */
const passwordExpiryHours = 24;

/**
 * Empties an account's trust registry entry and records `resetAt`, creating the entry when there
 * is none, and returns the entry's state before and after, for the audit event that records it. passwordExpiresAt
 * is set when given and removed otherwise, so an earlier reset's expiry never carries over.
 */
async function emptyTrust(
  tx: ProvisionerTx,
  userId: string,
  resetAt: Date,
  passwordExpiresAt?: Date,
): Promise<{ before: Record<string, unknown> | null; after: Record<string, unknown> }> {
  const entry = await tx.factorTrust.findOne({ _id: userId });
  const fields = {
    trustedFactorIds: [],
    resetAt,
    ...(passwordExpiresAt ? { passwordExpiresAt } : {}),
    updatedAt: resetAt,
  };
  let version = 1;
  if (!entry) {
    await tx.factorTrust.insertOne({ _id: userId, ...fields, version });
  } else {
    const previous = Number(entry.version);
    const updated = await tx.factorTrust.updateOne(
      { _id: userId, version: previous },
      {
        $set: fields,
        ...(passwordExpiresAt ? {} : { $unset: { passwordExpiresAt: "" } }),
        $inc: { version: 1 },
      },
    );
    if (updated.matchedCount === 0) fail("conflict", "The trust changed meanwhile; try again.");
    version = previous + 1;
  }
  const stateOf = (source: Record<string, unknown>) => ({
    trustedFactorIds: source.trustedFactorIds,
    ...(source.resetAt instanceof Date ? { resetAt: source.resetAt } : {}),
    ...(source.passwordExpiresAt instanceof Date
      ? { passwordExpiresAt: source.passwordExpiresAt }
      : {}),
  });
  return {
    before: entry ? { version: Number(entry.version), ...stateOf(entry) } : null,
    after: { version, ...stateOf(fields) },
  };
}

const trustedIds = (entry: Record<string, unknown>): string[] =>
  Array.isArray(entry.trustedFactorIds)
    ? entry.trustedFactorIds.filter((id): id is string => typeof id === "string")
    : [];

/** The context inside a transaction; grants and uses dated more than 5 s ahead are set aside. */
async function readEnrolment(tx: ProvisionerTx, userId: string): Promise<EnrolmentContext> {
  const ahead = new Date(Date.now() + clockAllowanceMs);
  const entry = await tx.factorTrust.findOne({ _id: userId });
  const grant = await tx.enrolmentGrants.findOne(
    { authUserId: userId, createdAt: { $lte: ahead } },
    { sort: { createdAt: -1, _id: -1 } },
  );
  const use = await tx.enrolmentGrantUses.findOne(
    { authUserId: userId, usedAt: { $lte: ahead } },
    { sort: { usedAt: -1, _id: -1 } },
  );
  return {
    trust: entry && {
      version: Number(entry.version),
      trustedFactorIds: trustedIds(entry),
      ...(entry.resetAt instanceof Date ? { resetAt: entry.resetAt } : {}),
    },
    grant: grant && {
      grantId: String(grant._id),
      reason: String(grant.reason),
      issuedBy: String(grant.issuedBy),
      createdAt: grant.createdAt as Date,
      allowedUntil: grant.allowedUntil as Date,
    },
    use: use && {
      grantId: String(use._id),
      factorId: String(use.factorId),
      usedAt: use.usedAt as Date,
    },
  };
}

function accountId(value: unknown): string {
  if (typeof value !== "string" || !userIdPattern.test(value)) {
    return fail("invalid_input", "The account id must be a lowercase UUID.");
  }
  return value;
}

function parseMembership(input: MembershipInput) {
  const known = ["personId", "role", "status", "reassignTo"];
  const unknown = Object.keys(input ?? {}).filter((key) => !known.includes(key));
  if (unknown.length > 0)
    fail("invalid_input", `Unknown membership fields: ${unknown.join(", ")}.`);
  if (input.role !== undefined && !roles.includes(input.role))
    fail("invalid_input", "Unknown role.");
  if (input.status !== undefined && !["active", "disabled"].includes(input.status)) {
    fail("invalid_input", "The status must be active or disabled.");
  }
  if (input.reassignTo !== undefined) toObjectId(input.reassignTo, "reassignTo");
  return {
    personId: input.personId === undefined ? undefined : toObjectId(input.personId, "personId"),
    role: input.role,
    status: input.status,
    reassignTo: input.reassignTo,
  };
}

const grantsOf = (permission: Record<string, unknown> | null): string[] =>
  Array.isArray(permission?.grants) ? (permission.grants as string[]) : [];

function cliEvent(
  requestId: string,
  action: string,
  target: { type: "person" | "membership"; id: unknown },
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
) {
  return { at: new Date(), actor: auditActor(cliActor), action, target, before, after, requestId };
}

/** Whether the account's person is current: not terminated and not anonymised. */
async function personIsCurrent(tx: ProvisionerTx, personId: unknown): Promise<boolean> {
  const person = await tx.people.findOne({ _id: personId, ...currentPeople });
  return person !== null;
}

/** Refuses unless the account is an active hr member whose person is current. */
async function assertActiveHr(tx: ProvisionerTx, userId: string, who: string): Promise<void> {
  const membership = await tx.memberships.findOne({ _id: userId });
  const current =
    membership?.role === "hr" &&
    membership.status === "active" &&
    (await personIsCurrent(tx, membership.personId));
  if (!current) fail("not_authorized", `The ${who} must be an active HR member.`);
}

/**
 * Checks who acts for an operator-optional command: a named operator must be another active hr
 * member; with none named, the target must be the only active hr member with a current person,
 * so the command is the organisation's bootstrap. Returns the id recorded as the issuer.
 */
async function checkOperator(
  tx: ProvisionerTx,
  target: string,
  operator: string | null,
): Promise<string> {
  if (operator !== null) {
    await assertActiveHr(tx, operator, "operator");
    return operator;
  }
  const others = await tx.memberships.findMany(
    { _id: { $ne: target }, role: "hr", status: "active" },
    { limit: maxFindManyLimit, projection: { personId: 1 } },
  );
  const current =
    others.length === 0
      ? 0
      : await tx.people.countDocuments({
          _id: { $in: others.map((other) => other.personId) },
          ...currentPeople,
        });
  if (current > 0) {
    fail("not_authorized", "Another HR member exists; name them with --operator.");
  }
  return "none";
}

/**
 * Writes `grants` for an account, merged into its permissions document when it has one, so no
 * other grant in it is lost. Returns the new version.
 */
async function writeGrants(
  tx: ProvisionerTx,
  userId: string,
  permission: Record<string, unknown> | null,
  grants: string[],
  now: Date,
): Promise<number> {
  const grantedAt = grants.includes("people.manage") ? { grantedAt: now } : {};
  if (!permission) {
    await tx.permissions.insertOne({
      _id: userId,
      grants,
      ...grantedAt,
      updatedAt: now,
      version: 1,
    });
    return 1;
  }
  const version = Number(permission.version);
  const updated = await tx.permissions.updateOne(
    { _id: userId, version },
    { $set: { grants, ...grantedAt, updatedAt: now }, $inc: { version: 1 } },
  );
  if (updated.matchedCount === 0) fail("conflict", "The grants changed meanwhile; try again.");
  return version + 1;
}

/**
 * Refuses a client that is not authenticated as the provisioner user of `database`, so every
 * command provably runs with the provisioner's role and no other. The message names no URL.
 */
function assertProvisionerClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== provisionerUser || credentials.source !== database) {
    throw new Error("The provisioner must connect as the provisioner user of its database.");
  }
}

export function createProvisioner(dependencies: Dependencies): Provisioner {
  return buildProvisioner(dependencies, {});
}

/**
 * The same provisioner with pause points for concurrency tests. It refuses to run outside the
 * test runner, and a scan in provisioner.test.ts allows no application file to name it.
 */
export function createProvisionerWithTestHooks(
  dependencies: Dependencies,
  testHooks: ProvisionerTestHooks,
): Provisioner {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("Test hooks are available only under the test runner.");
  }
  return buildProvisioner(dependencies, testHooks);
}

function buildProvisioner(
  { client, database, transactionTimeLimitMs }: Dependencies,
  hooks: ProvisionerTestHooks,
): Provisioner {
  assertProvisionerClient(client, database);
  let migrated = false;

  /**
   * Refuses to write before migration 4 has created the permissions collection with its
   * validator: an insert would otherwise create the collection unvalidated. Every command but
   * movePermissions also needs the memberships validator of migration 4, which no longer
   * requires a permissions list in each membership.
   */
  async function assertSchema(stage: "moving" | "migrated"): Promise<void> {
    if (migrated) return;
    const permissions = await collectionRules(client, database, collections.permissions);
    if (
      !permissions?.validator?.$jsonSchema ||
      permissions.validationLevel !== "strict" ||
      permissions.validationAction !== "error"
    ) {
      throw new Error(
        "The permissions collection is not set up yet; run `npm run data:setup` first.",
      );
    }
    const memberships = await collectionRules(client, database, collections.memberships);
    const required: unknown = memberships?.validator?.$jsonSchema?.required;
    const done = Array.isArray(required) && !required.includes("permissions");
    if (done) migrated = true;
    else if (stage === "migrated") {
      throw new Error(
        "Migration 4 has not finished: run `npm run auth:provision -- move-permissions`, " +
          "then `npm run data:setup`.",
      );
    }
  }

  /**
   * Runs one command's transaction. Every command ends by touching activePeopleManagers, as the
   * people service does for every write, so a command and any concurrent privileged change
   * conflict and the retried one sees the other's result.
   */
  async function transact<T>(
    stage: "moving" | "migrated",
    work: (tx: ProvisionerTx) => Promise<T>,
    write = true,
  ): Promise<T> {
    await assertSchema(stage);
    try {
      return await inProvisionerTransaction(
        client,
        database,
        async (tx) => {
          hooks.attempt?.();
          const result = await work(tx);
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
        fail("conflict", "A record with the same employee number, email or account exists.");
      }
      if (error instanceof TransactionTimeLimit) {
        fail("busy", "The organisation is busy with other changes; try again shortly.");
      }
      throw error;
    }
  }

  async function createMembership(
    tx: ProvisionerTx,
    userId: string,
    input: ReturnType<typeof parseMembership>,
    requestId: string,
  ) {
    if (!input.personId) {
      return fail("invalid_input", "A new membership needs the person it belongs to.");
    }
    if (!input.role) return fail("invalid_input", "A new membership needs a role.");
    const state: MembershipState = { role: input.role, status: input.status ?? "active" };
    const person = await tx.people.findOne({ _id: input.personId });
    if (!person) return fail("not_found", "No such person.");
    if (state.status === "active") await assertCurrentPerson(tx, person._id);
    if (person.authUserId && person.authUserId !== userId) {
      fail("conflict", "This person is linked to another account.");
    }
    if (await tx.memberships.findOne({ personId: person._id })) {
      fail("conflict", "This person already has a membership.");
    }
    // A grant can exist only for an active hr membership.
    const granted = await holdsPeopleManage(tx, userId);
    if (granted && !managesPeople(state, granted)) {
      fail("revoke_first", "This account holds people.manage; revoke it first.");
    }
    await hooks.beforeGuard?.();
    if (granted) await touchOnce(tx, ["activePeopleManagers"]);
    await hooks.afterGuard?.();

    const now = new Date();
    await tx.memberships.insertOne({
      _id: userId,
      personId: person._id,
      ...state,
      createdAt: now,
      updatedAt: now,
      version: 1,
    });
    if (!person.authUserId) {
      const version = Number(person.version);
      const linked = await tx.people.updateOne(
        { _id: person._id, version, authUserId: { $exists: false } },
        { $set: { authUserId: userId, updatedAt: now }, $inc: { version: 1 } },
      );
      if (linked.matchedCount === 0) fail("conflict", "The person changed meanwhile; try again.");
      await tx.auditEvents.insertOne(
        cliEvent(
          requestId,
          "person.update",
          { type: "person", id: person._id },
          { version },
          { version: version + 1, authUserId: userId, changed: ["authUserId"] },
        ),
      );
    }
    await tx.auditEvents.insertOne(
      cliEvent(requestId, "membership.create", { type: "membership", id: userId }, null, {
        ...state,
        version: 1,
      }),
    );
    // A new HR member enrols with this code. Only a provision grant lets an account with no
    // registry entry change its first password at aal1.
    if (state.role !== "hr") return { version: 1, created: true, changed: true };
    const { code } = await issueEnrolmentGrant(tx, userId, "provision", "none", requestId);
    return { version: 1, created: true, changed: true, enrolmentCode: code };
  }

  return {
    async ensurePerson(input) {
      const person = parsePersonInput(input, { allowRoot: true, statuses: ["active"] });
      return transact("migrated", async (tx) => {
        // Idempotent for the command line only: the same employee number and work email is the
        // person already made.
        const existing = await tx.people.findOne({ employeeNumber: person.employeeNumber });
        if (existing) {
          if (existing.workEmail !== person.workEmail) {
            fail("conflict", "This employee number belongs to a person with another work email.");
          }
          return { personId: String(existing._id), created: false };
        }
        const _id = await insertNewPerson(tx, cliActor, person, randomUUID());
        return { personId: String(_id), created: true };
      });
    },

    async setMembership(userIdInput, membershipInput) {
      const userId = accountId(userIdInput);
      const input = parseMembership(membershipInput);
      return transact("migrated", async (tx) => {
        const requestId = randomUUID();
        const membership = await tx.memberships.findOne({ _id: userId });
        if (!membership) return createMembership(tx, userId, input, requestId);
        if (input.personId && !sameId(input.personId, membership.personId)) {
          fail("invalid_input", "This account belongs to another person.");
        }

        const before = membership as unknown as MembershipState & { version: number };
        const next: MembershipState = {
          role: input.role ?? before.role,
          status: input.status ?? before.status,
        };
        if (next.role === before.role && next.status === before.status) {
          return { version: before.version, created: false, changed: false };
        }
        if (next.status === "active" && before.status !== "active") {
          await assertCurrentPerson(tx, membership.personId);
        }
        // As in the people service: a grant holder is demoted or disabled only after a revoke,
        // so no dormant grant is left to revive later.
        const granted = await holdsPeopleManage(tx, userId);
        if (granted && !managesPeople(next, granted)) {
          fail(
            "revoke_first",
            "This member holds people.manage; revoke it first " +
              "(npm run auth:provision -- revoke <email>).",
          );
        }
        await hooks.beforeGuard?.();
        if (managesPeople(before, granted) || managesPeople(next, granted)) {
          await touchOnce(tx, ["activePeopleManagers"]);
        }
        await hooks.afterGuard?.();

        const updated = await tx.memberships.updateOne(
          { _id: userId, version: before.version },
          { $set: { ...next, updatedAt: new Date() }, $inc: { version: 1 } },
        );
        if (updated.matchedCount === 0) fail("conflict", "The membership changed meanwhile.");
        // A member promoted to hr starts with an empty registry entry, as after a reset: no factor
        // they enrolled before counts, and their password changes need a second factor once they
        // enrol. Only a freshly invited HR member has no entry and sets a first password at aal1.
        // The event records the entry's change beside the membership's.
        const factorTrust =
          next.role === "hr" && before.role !== "hr"
            ? await emptyTrust(tx, userId, new Date())
            : undefined;
        await tx.auditEvents.insertOne(
          cliEvent(
            requestId,
            "membership.update",
            { type: "membership", id: userId },
            { role: before.role, status: before.status, version: before.version },
            { ...next, version: before.version + 1, ...(factorTrust ? { factorTrust } : {}) },
          ),
        );
        // The people service's leaver rule: a manager who is disabled or
        // demoted to employee hands their direct reports to `reassignTo`, or is refused while
        // they have any. leaveManagement touches reportingLines.
        if (next.status === "disabled" || next.role === "employee") {
          await leaveManagement(tx, cliActor, membership, input.reassignTo, requestId);
        }
        return { version: before.version + 1, created: false, changed: true };
      });
    },

    async grant(userIdInput) {
      const userId = accountId(userIdInput);
      return transact("migrated", async (tx) => {
        const membership = await tx.memberships.findOne({ _id: userId });
        if (!membership) return fail("not_found", "No such membership.");
        // A grant needs an active hr membership and a current person.
        if (membership.role !== "hr" || membership.status !== "active") {
          fail("invalid_input", "people.manage needs an active hr membership; change it first.");
        }
        if (!(await personIsCurrent(tx, membership.personId))) {
          fail("invalid_input", "people.manage needs a current person.");
        }
        const permission = await tx.permissions.findOne({ _id: userId });
        const grants = grantsOf(permission);
        if (grants.includes("people.manage")) return { changed: false };
        await hooks.beforeGuard?.();
        await touchOnce(tx, ["activePeopleManagers"]);
        await hooks.afterGuard?.();

        const after = [...grants, "people.manage"];
        const version = await writeGrants(tx, userId, permission, after, new Date());
        await tx.auditEvents.insertOne(
          cliEvent(
            randomUUID(),
            "permission.grant",
            { type: "membership", id: userId },
            { grants, version: permission ? Number(permission.version) : null },
            { grants: after, version },
          ),
        );
        return { changed: true };
      });
    },

    async revoke(userIdInput) {
      const userId = accountId(userIdInput);
      return transact("migrated", async (tx) => {
        const permission = await tx.permissions.findOne({ _id: userId });
        const grants = grantsOf(permission);
        if (!grants.includes("people.manage")) return { changed: false };
        const membership = await tx.memberships.findOne({ _id: userId });
        await hooks.beforeGuard?.();
        await touchOnce(tx, ["activePeopleManagers"]);
        // The last account that can manage people keeps its grant.
        const counts =
          managesPeople(membership as Partial<MembershipState> | null, true) &&
          (await personIsCurrent(tx, membership?.personId));
        if (counts && (await countOtherPeopleManagers(tx, userId)) < 1) {
          fail("last_people_manager", "The last member who manages people keeps the grant.");
        }
        await hooks.afterGuard?.();

        const after = grants.filter((grant) => grant !== "people.manage");
        const version = await writeGrants(tx, userId, permission, after, new Date());
        await tx.auditEvents.insertOne(
          cliEvent(
            randomUUID(),
            "permission.revoke",
            { type: "membership", id: userId },
            { grants, version: Number(permission!.version) },
            { grants: after, version },
          ),
        );
        return { changed: true };
      });
    },

    async findPerson(by) {
      const filter =
        "employeeNumber" in by
          ? { employeeNumber: String(by.employeeNumber) }
          : { workEmail: String(by.workEmail) };
      return transact(
        "migrated",
        async (tx) => {
          const person = await tx.people.findOne(filter);
          if (!person) return null;
          return {
            personId: String(person._id),
            ...(person.authUserId ? { authUserId: String(person.authUserId) } : {}),
          };
        },
        false,
      );
    },

    async findMembership(userIdInput) {
      const userId = accountId(userIdInput);
      return transact(
        "migrated",
        async (tx) => {
          const membership = await tx.memberships.findOne({ _id: userId });
          return membership
            ? {
                role: membership.role as Role,
                status: membership.status as MembershipState["status"],
              }
            : null;
        },
        false,
      );
    },

    async findCode(kind, code) {
      if (typeof code !== "string") return fail("invalid_input", "A code must be text.");
      return transact(
        "migrated",
        async (tx) => {
          const found = await (kind === "department" ? tx.departments : tx.locations).findOne({
            code,
          });
          return found ? String(found._id) : null;
        },
        false,
      );
    },

    async authenticatorReset(targetInput, operatorInput, step) {
      const target = accountId(targetInput);
      const operator = operatorInput === null ? null : accountId(operatorInput);
      if (target === operator) {
        fail("self_change", "An HR member cannot reset their own authenticator.");
      }
      const requestId = String(step?.requestId ?? "");
      if (!/^[0-9a-f-]{36}$/.test(requestId)) fail("invalid_input", "The request id is not valid.");
      const details =
        step.stage === "requested"
          ? Array.isArray(step.factorIds) && step.factorIds.every((id) => typeof id === "string")
            ? { factorIds: [...step.factorIds] }
            : fail("invalid_input", "factorIds must be a list of ids.")
          : Number.isInteger(step.factorsRemoved) && step.factorsRemoved >= 0
            ? { factorsRemoved: step.factorsRemoved }
            : fail("invalid_input", "factorsRemoved must be a whole number.");
      if (
        step.stage === "requested" &&
        !["boolean", "undefined"].includes(typeof step.expirePassword)
      ) {
        fail("invalid_input", "expirePassword must be true or false.");
      }
      const expirePassword = step.stage === "requested" && step.expirePassword === true;
      return transact("migrated", async (tx) => {
        await assertActiveHr(tx, target, "target");
        const issuedBy = await checkOperator(tx, target, operator);
        // The request empties the registry entry before the command ends any session or removes
        // any factor (see the type's comment); its event records the entry's change.
        const now = new Date();
        const factorTrust =
          step.stage === "requested"
            ? await emptyTrust(
                tx,
                target,
                now,
                expirePassword
                  ? new Date(now.getTime() + passwordExpiryHours * 3_600_000)
                  : undefined,
              )
            : undefined;
        await tx.auditEvents.insertOne(
          cliEvent(
            requestId,
            step.stage === "requested"
              ? "membership.authenticator_reset_requested"
              : "membership.authenticator_reset",
            { type: "membership", id: target },
            null,
            // Declared on the command line: anyone running it can name any HR member.
            {
              operator: issuedBy,
              operatorDeclared: operator !== null,
              ...(operator === null ? { bootstrap: true } : {}),
              ...details,
              ...(factorTrust ? { expirePassword, factorTrust } : {}),
            },
          ),
        );
        if (step.stage === "requested") return {};
        // Issued once the factors are gone and the ban is restored, so the code is the member's
        // only way back to an authenticator.
        const { code } = await issueEnrolmentGrant(tx, target, "reset", issuedBy, requestId);
        return { enrolmentCode: code };
      });
    },

    async enrolmentGrant(targetInput, operatorInput, verifiedInput) {
      const target = accountId(targetInput);
      const operator = operatorInput === null ? null : accountId(operatorInput);
      if (target === operator) {
        fail("self_change", "An HR member cannot issue their own enrolment code.");
      }
      const verified =
        Array.isArray(verifiedInput) && verifiedInput.every((id) => typeof id === "string")
          ? new Set(verifiedInput)
          : fail("invalid_input", "verifiedFactorIds must be a list of ids.");
      const requestId = randomUUID();
      return transact("migrated", async (tx) => {
        await assertActiveHr(tx, target, "target");
        const issuedBy = await checkOperator(tx, target, operator);
        const entry = await tx.factorTrust.findOne({ _id: target });
        const trusted = Array.isArray(entry?.trustedFactorIds)
          ? (entry.trustedFactorIds as unknown[]).some((id) => verified.has(String(id)))
          : false;
        if (trusted) {
          fail("conflict", "This member has a trusted authenticator; reset it instead.");
        }
        const { code } = await issueEnrolmentGrant(tx, target, "bootstrap", issuedBy, requestId);
        return { enrolmentCode: code };
      });
    },

    async trustFactors(userInput, factorInput, options = {}) {
      const userId = accountId(userInput);
      const factorIds =
        Array.isArray(factorInput) &&
        factorInput.length <= maxTrustedFactors &&
        factorInput.every((id) => typeof id === "string" && userIdPattern.test(id)) &&
        new Set(factorInput).size === factorInput.length
          ? [...factorInput]
          : fail("invalid_input", `factorIds must be at most ${maxTrustedFactors} distinct ids.`);
      const { resetAt } = options;
      if (
        resetAt !== undefined &&
        resetAt !== null &&
        !(resetAt instanceof Date && !Number.isNaN(resetAt.getTime()))
      ) {
        fail("invalid_input", "resetAt must be a date, or null to clear it.");
      }
      const requestId = randomUUID();
      return transact("migrated", async (tx) => {
        const membership = await tx.memberships.findOne({ _id: userId });
        if (membership?.role !== "hr") {
          fail("not_authorized", "Only an hr account's authenticators are trusted.");
        }
        const now = new Date();
        const entry = await tx.factorTrust.findOne({ _id: userId });
        // resetAt left out keeps the entry's own; only an explicit null clears it, so a call that
        // only changes the trusted ids can never reopen tokens issued before a reset.
        const kept = resetAt === undefined ? (entry?.resetAt as Date | undefined) : undefined;
        const nextResetAt = resetAt ?? kept;
        let version = 1;
        if (!entry) {
          await tx.factorTrust.insertOne({
            _id: userId,
            trustedFactorIds: factorIds,
            ...(nextResetAt ? { resetAt: nextResetAt } : {}),
            updatedAt: now,
            version,
          });
        } else {
          const before = Number(entry.version);
          const updated = await tx.factorTrust.updateOne(
            { _id: userId, version: before },
            {
              $set: {
                trustedFactorIds: factorIds,
                ...(resetAt ? { resetAt } : {}),
                updatedAt: now,
              },
              ...(resetAt === null ? { $unset: { resetAt: "" } } : {}),
              $inc: { version: 1 },
            },
          );
          if (updated.matchedCount === 0) {
            fail("conflict", "The trust changed meanwhile; try again.");
          }
          version = before + 1;
        }
        // Both sides carry the trusted ids and resetAt, so the record shows what changed. Factor
        // ids are not secrets.
        const stateOf = (ids: unknown, at: unknown) => ({
          trustedFactorIds: ids,
          ...(at instanceof Date ? { resetAt: at } : {}),
        });
        await tx.auditEvents.insertOne(
          cliEvent(
            requestId,
            "membership.factor_trust",
            { type: "membership", id: userId },
            entry
              ? {
                  version: Number(entry.version),
                  ...stateOf(entry.trustedFactorIds, entry.resetAt),
                }
              : null,
            { version, ...stateOf(factorIds, nextResetAt) },
          ),
        );
        return { version };
      });
    },

    async enrolmentContext(userInput) {
      const userId = accountId(userInput);
      return transact("migrated", (tx) => readEnrolment(tx, userId), false);
    },

    async confirmEnrolment(targetInput, operatorInput, step) {
      const target = accountId(targetInput);
      const operator = operatorInput === null ? null : accountId(operatorInput);
      if (target === operator) fail("self_change", "An HR member cannot confirm their own.");
      const { factorId, factorCreatedAt, version } = step ?? {};
      const valid =
        typeof factorId === "string" &&
        userIdPattern.test(factorId) &&
        factorCreatedAt instanceof Date &&
        !Number.isNaN(factorCreatedAt.getTime()) &&
        (version === null || (Number.isInteger(version) && version > 0));
      if (!valid)
        fail("invalid_input", "The factor, its creation time or the version is not valid.");
      const changed = () => fail("conflict", "The trust changed meanwhile; run it again.");
      const requestId = randomUUID();
      return transact("migrated", async (tx) => {
        await assertActiveHr(tx, target, "target");
        const issuedBy = await checkOperator(tx, target, operator);
        const context = await readEnrolment(tx, target);
        if ((context.trust?.version ?? null) !== version) changed();
        const refusal = setupRefusal(context, factorId, factorCreatedAt);
        if (refusal) fail("conflict", `Not confirmed: ${refusal}`);
        const before = context.trust?.trustedFactorIds ?? [];
        if (before.length >= maxTrustedFactors) {
          fail("conflict", "This member's trusted ids are full; reset the authenticator first.");
        }
        const after = [...before, factorId];
        const now = new Date();
        if (version === null) {
          await tx.factorTrust.insertOne({
            _id: target,
            trustedFactorIds: after,
            updatedAt: now,
            version: 1,
          });
        } else {
          const updated = await tx.factorTrust.updateOne(
            { _id: target, version },
            { $set: { trustedFactorIds: after, updatedAt: now }, $inc: { version: 1 } },
          );
          if (updated.matchedCount === 0) changed();
        }
        await tx.auditEvents.insertOne(
          cliEvent(
            requestId,
            "factor.confirmed",
            { type: "membership", id: target },
            version === null ? null : { version, trustedFactorIds: before },
            // Declared on the command line, as for the reset: attribution, not proof.
            {
              version: (version ?? 0) + 1,
              trustedFactorIds: after,
              factorId,
              grantId: context.grant!.grantId,
              reason: context.grant!.reason,
              usedAt: context.use!.usedAt,
              operator: issuedBy,
              operatorDeclared: operator !== null,
              ...(operator === null ? { bootstrap: true } : {}),
            },
          ),
        );
        return { bootstrap: operator === null };
      });
    },

    async movePermissions() {
      let moved = 0;
      const dropped: string[] = [];
      // One account per transaction, so a long move never holds the guard.
      for (let step = 0; step < 10_000; step += 1) {
        const outcome = await transact("moving", async (tx) => {
          const legacy = await tx.memberships.findOne({ permissions: "people.manage" });
          if (!legacy) return "done" as const;
          const userId = String(legacy._id);
          // Only a grant that would count today moves: one on a disabled or
          // non-hr membership, or of a person who has left, is dropped rather than kept dormant.
          const keeps =
            managesPeople(legacy as Partial<MembershipState>, true) &&
            (await personIsCurrent(tx, legacy.personId));
          const now = new Date();
          const permission = await tx.permissions.findOne({ _id: userId });
          const grants = grantsOf(permission);
          let after = grants;
          if (keeps && !grants.includes("people.manage")) {
            after = [...grants, "people.manage"];
            await writeGrants(tx, userId, permission, after, now);
          }
          // An empty list is valid before and after migration 4, so the move works in between.
          const version = Number(legacy.version);
          const updated = await tx.memberships.updateOne(
            { _id: userId, version },
            { $set: { permissions: [], updatedAt: now }, $inc: { version: 1 } },
          );
          if (updated.matchedCount === 0) fail("conflict", "A membership changed meanwhile.");
          await tx.auditEvents.insertOne(
            cliEvent(
              randomUUID(),
              "permission.move",
              { type: "membership", id: userId },
              { membershipPermissions: ["people.manage"], version },
              { membershipPermissions: [], grants: after, version: version + 1 },
            ),
          );
          return { userId, keeps };
        });
        if (outcome === "done") return { moved, dropped };
        if (outcome.keeps) moved += 1;
        else dropped.push(outcome.userId);
      }
      throw new Error("move-permissions stopped after 10000 accounts; run it again.");
    },
  };
}

/**
 * The provisioner over MONGODB_PROVISIONER_URL, for the command line, with a close() for its
 * connection. The URL is checked like every other MongoDB URL, so a remote host without verified
 * TLS is refused. The provisioner URL lives in .env.data, never in a file Next.js loads.
 */
export function openProvisioner(
  env: Record<string, string | undefined> = process.env,
): Provisioner & { close(): Promise<void> } {
  if (!env.MONGODB_PROVISIONER_URL) {
    throw new Error(
      "MONGODB_PROVISIONER_URL must be set; npm run data:setup writes it to .env.data.",
    );
  }
  const { url, database } = readDataConfig({
    MONGODB_URL: env.MONGODB_PROVISIONER_URL,
    MONGODB_DATABASE: env.MONGODB_DATABASE,
  });
  const client = createMongoClient(url);
  return { ...createProvisioner({ client, database }), close: () => client.close() };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
