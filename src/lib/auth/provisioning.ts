/**
 * Account provisioning from the command line. This is the only module that uses the Supabase
 * secret key and the only one that imports the MongoDB provisioner, the sole writer of
 * people.manage. The application never imports it:
 *
 *   npm run auth:provision -- ensure-person <employee number> <email> --given <name>
 *       --family <name> --title <job title> --department <code> --location <code>
 *       (--manager <employee number> | --root)
 *   npm run auth:provision -- invite|create <email> <employee|manager|hr> [--person <number>]
 *   npm run auth:provision -- role <email> <employee|manager|hr> [--reassign-to <number>]
 *   npm run auth:provision -- grant|revoke <email>          (people.manage)
 *   npm run auth:provision -- disable <email> [--reassign-to <number>]
 *   npm run auth:provision -- enable <email>
 *   npm run auth:provision -- move-permissions
 *   npm run auth:provision -- reset-authenticator <email> [--operator <email>] [--expire-password]
 *   npm run auth:provision -- enrolment-grant <email> [--operator <email>]
 *   npm run auth:provision -- confirm-enrolment <email> [--operator <email>]
 *
 * reset-authenticator first empties the member's trust registry entry and records the reset, so
 * no factor and no earlier token counts for HR access from then on; then it bans the account, ends
 * their sessions (their refresh tokens go with them), removes their MFA factors until none remain,
 * and lifts the ban again unless the membership is disabled by then. It prints a one-time
 * enrolment code, valid for four hours, with which they enrol again. Until they do, they cannot
 * change their password, unless --expire-password was given: then, within 24 hours, they may
 * choose one once from a password reset link. --operator names the HR member who asked for the
 * reset; anyone running the command can name anyone, so the audit event records it as declared,
 * for attribution only. It may be left out only when the member is the sole active HR member, and
 * the reset is then recorded as a bootstrap with operator "none".
 *
 * enrolment-grant prints a new enrolment code for an active HR member who has no trusted
 * authenticator, replacing any earlier code; --operator is needed as for the reset. create and
 * invite with role hr print the member's first code. A code is printed once and stored nowhere:
 * the database keeps only its hash.
 *
 * The first HR member of a freshly seeded database: the seed has a root person and no accounts, so
 * attach the account to that person and grant it, `create <email> hr --person <root's number>`
 * then `grant <email>`. Everyone else follows: ensure-person under an existing manager, create or
 * invite, and grant for HR members who manage people.
 *
 * Memberships live in MongoDB only. Each command writes its stores in this order, so a failure part
 * way leaves the account with no more access than before, and rerunning the command finishes it:
 * - invite, create: the Supabase account, then the MongoDB membership;
 * - role, grant, revoke: MongoDB only;
 * - disable: MongoDB, then the Supabase ban, then every session ended;
 * - enable: MongoDB is checked first, then the Supabase ban is lifted, then MongoDB re-activated;
 * - reset-authenticator: MongoDB records the request and empties the trust registry entry,
 *   Supabase bans the account, ends the sessions, removes the factors and restores the ban from
 *   the membership's status at that moment, then MongoDB records the outcome and the new code.
 * - role: promoting a member to hr also empties their trust registry entry, so they enrol before
 *   any password change; only a freshly invited HR member sets a first password without one.
 * PostgreSQL's old membership rows are no longer written or read; they are stale until the next
 * database migration drops them.
 *
 * Only synthetic example.com addresses are accepted.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import {
  openProvisioner,
  ProvisioningError,
  type EnrolmentContext,
  type Provisioner,
  setupRefusal,
} from "../data/internal/provisioner/provisioner";

// Long enough that a disabled account cannot sign in again until it is re-enabled.
const disabledBanDuration = "876000h";

export function createAdminClient(
  env: Record<string, string | undefined> = process.env,
): SupabaseClient {
  const url = env.SUPABASE_URL;
  const secretKey = env.SUPABASE_SECRET_KEY;
  if (!url || !secretKey) {
    throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY must be set.");
  }

  return createClient(url, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

export function assertSyntheticEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!/^[a-z0-9._+-]+@example\.com$/.test(normalized)) {
    throw new Error("Only synthetic example.com email addresses can be provisioned.");
  }
  return normalized;
}

export async function findUserIdByEmail(admin: SupabaseClient, email: string): Promise<string> {
  const normalized = assertSyntheticEmail(email);

  for (let page = 1; ; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(`Could not list users: ${error.message}`);

    const user = data.users.find((candidate) => candidate.email?.toLowerCase() === normalized);
    if (user) return user.id;
    if (data.users.length < 1000) break;
  }

  throw new Error("No account exists for that email address.");
}

/**
 * Creates a confirmed account with a generated password and no membership: the first step of
 * `create`, and on its own the fixture for an account without one. It writes Supabase only.
 */
export async function createAccount(
  admin: SupabaseClient,
  email: string,
  password: string = randomBytes(18).toString("base64url"),
): Promise<{ userId: string; password: string }> {
  const { data, error } = await admin.auth.admin.createUser({
    email: assertSyntheticEmail(email),
    password,
    email_confirm: true,
  });
  if (error) throw new Error(`Could not create the user: ${error.message}`);
  return { userId: data.user.id, password };
}

export { ProvisioningError, type EnrolmentContext };

export type Stores = {
  admin: SupabaseClient;
  provisioner: Provisioner;
  /** Ends every session of an account; replaceable in tests. */
  endSessions?: (userId: string) => Promise<void>;
  /** The operator's terminal, for confirm-enrolment's questions; none refuses that command. */
  terminal?: Terminal | null;
};
export type MembershipRole = "employee" | "manager" | "hr";
const membershipRoles: readonly string[] = ["employee", "manager", "hr"];

export function assertMembershipRole(role: string): MembershipRole {
  if (!membershipRoles.includes(role)) {
    throw new Error(`Role must be one of: ${membershipRoles.join(", ")}.`);
  }
  return role as MembershipRole;
}

/** The account id for an email, or null when no account has it. */
async function accountFor(admin: SupabaseClient, email: string): Promise<string | null> {
  try {
    return await findUserIdByEmail(admin, email);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("No account exists")) return null;
    throw error;
  }
}

async function requireAccount(admin: SupabaseClient, email: string): Promise<string> {
  return findUserIdByEmail(admin, email);
}

async function personId(provisioner: Provisioner, employeeNumber: string): Promise<string> {
  const person = await provisioner.findPerson({ employeeNumber });
  if (!person) throw new Error(`No person has employee number ${employeeNumber}.`);
  return person.personId;
}

async function codeId(
  provisioner: Provisioner,
  kind: "department" | "location",
  code: string,
): Promise<string> {
  const id = await provisioner.findCode(kind, code);
  if (!id) throw new Error(`No ${kind} has the code ${code}.`);
  return id;
}

export type PersonArguments = {
  employeeNumber: string;
  email: string;
  given: string;
  family: string;
  title: string;
  department: string;
  location: string;
  /** The manager's employee number, or null for the organisation's root. */
  manager: string | null;
  startDate?: Date;
};

export async function ensurePersonCommand({ provisioner }: Stores, input: PersonArguments) {
  return provisioner.ensurePerson({
    employeeNumber: input.employeeNumber,
    workEmail: assertSyntheticEmail(input.email),
    name: { given: input.given, family: input.family },
    jobTitle: input.title,
    departmentId: await codeId(provisioner, "department", input.department),
    locationId: await codeId(provisioner, "location", input.location),
    startDate: input.startDate ?? new Date(new Date().toISOString().slice(0, 10)),
    managerId: input.manager === null ? null : await personId(provisioner, input.manager),
  });
}

/**
 * Creates (or invites) the account for a person, then its MongoDB membership. A named refusal
 * from MongoDB wrote nothing; an unknown outcome is reported with a rerun instruction, never as
 * success. A rerun finds the account by email instead of creating a second one, and the membership
 * step is idempotent.
 */
export async function provisionAccount(
  { admin, provisioner }: Stores,
  input: { email: string; role: MembershipRole; person?: string; invite: boolean },
): Promise<{ userId: string; password?: string; enrolmentCode?: string }> {
  const email = assertSyntheticEmail(input.email);
  const person = input.person
    ? await provisioner.findPerson({ employeeNumber: input.person })
    : await provisioner.findPerson({ workEmail: email });
  if (!person) {
    throw new Error("No person for this account: run ensure-person first, or pass --person.");
  }
  let userId = await accountFor(admin, email);
  if (person.authUserId && person.authUserId !== userId) {
    throw new Error("This person is linked to another account.");
  }
  // Re-running create or invite never re-activates a disabled account.
  if (userId && (await provisioner.findMembership(userId))?.status === "disabled") {
    throw new Error("This account is disabled; use enable to re-activate it.");
  }
  let password: string | undefined;
  if (!userId) {
    if (input.invite) {
      const { data, error } = await admin.auth.admin.inviteUserByEmail(email);
      if (error) throw new Error(`Could not invite the user: ${error.message}`);
      userId = data.user.id;
    } else {
      ({ userId, password } = await createAccount(admin, email));
    }
  }
  let enrolmentCode: string | undefined;
  try {
    ({ enrolmentCode } = await provisioner.setMembership(userId, {
      personId: person.personId,
      role: input.role,
      status: "active",
    }));
  } catch (error) {
    if (named(error)) throw error;
    throw new Error("MongoDB did not confirm the membership. Run the command again.", {
      cause: error,
    });
  }
  return {
    userId,
    ...(password ? { password } : {}),
    ...(enrolmentCode ? { enrolmentCode } : {}),
  };
}

/** Refusals the people rules name: MongoDB wrote nothing, so the command changed nothing. */
const definiteRefusals = new Set([
  "revoke_first",
  "last_people_manager",
  "reports_need_manager",
  "invalid_input",
  "invalid_reference",
  "not_found",
  "conflict",
  "self_change",
  "not_authorized",
]);

const named = (error: unknown) =>
  error instanceof ProvisioningError && definiteRefusals.has(error.code);

/** The refusal for an account that has no MongoDB membership: nothing gives it access. */
const noMembership = () =>
  new Error("This account has no membership in MongoDB; run create with --person to give it one.");

/**
 * Changes a membership in MongoDB. A named refusal wrote nothing and is reported as it is; an
 * unknown outcome (busy, a timeout) is reported with a rerun instruction, never as success.
 */
async function changeMembership(
  { provisioner }: Stores,
  userId: string,
  change: { role?: MembershipRole; status?: "active" | "disabled"; reassignTo?: string },
): Promise<void> {
  if (!(await provisioner.findMembership(userId))) throw noMembership();
  const reassignTo = change.reassignTo ? await personId(provisioner, change.reassignTo) : undefined;
  try {
    await provisioner.setMembership(userId, {
      ...(change.role ? { role: change.role } : {}),
      ...(change.status ? { status: change.status } : {}),
      ...(reassignTo ? { reassignTo } : {}),
    });
  } catch (error) {
    if (named(error)) throw error;
    throw new Error("MongoDB did not confirm the change. Run the command again.", {
      cause: error,
    });
  }
}

export async function changeRole(
  stores: Stores,
  email: string,
  role: MembershipRole,
  reassignTo?: string,
): Promise<void> {
  await changeMembership(stores, await requireAccount(stores.admin, email), { role, reassignTo });
}

/**
 * Narrows MongoDB, then bans the account in Supabase and ends its sessions, so it is refused at
 * once rather than when its access token expires. The ban and the session
 * ending are applied even when the membership step failed (no membership, or an unknown outcome),
 * and every failure is reported together; a named refusal changes nothing.
 */
export async function disableAccount(
  stores: Stores,
  email: string,
  reassignTo?: string,
): Promise<void> {
  const userId = await requireAccount(stores.admin, email);
  let membershipFailure: unknown;
  try {
    await changeMembership(stores, userId, { status: "disabled", reassignTo });
  } catch (error) {
    // A named refusal (revoke first, reports need a manager) changed nothing: no ban either.
    if (named(error)) throw error;
    membershipFailure = error;
  }
  const { error: banError } = await stores.admin.auth.admin.updateUserById(userId, {
    ban_duration: disabledBanDuration,
  });
  const sessionsEnded = await (stores.endSessions ?? ((id) => endSessions(stores.admin, id)))(
    userId,
  ).then(
    () => null,
    (failure: unknown) => failure as Error,
  );
  const error = banError ?? sessionsEnded;
  if (membershipFailure) {
    const ban = error
      ? ` The ban or the session ending failed too: ${error.message}`
      : " The account is banned and its sessions are ended.";
    throw new Error(`${(membershipFailure as Error).message ?? membershipFailure}${ban}`, {
      cause: membershipFailure,
    });
  }
  if (error) {
    throw new Error(
      `Disabled, but the ban or the session ending failed; run disable again: ${error.message}`,
    );
  }
}

/**
 * Checks MongoDB has a membership, lifts the ban, then re-activates the membership in MongoDB
 * last. An account with no membership is refused before anything changes.
 */
export async function enableAccount(stores: Stores, email: string): Promise<void> {
  const userId = await requireAccount(stores.admin, email);
  if (!(await stores.provisioner.findMembership(userId))) throw noMembership();
  const { error } = await stores.admin.auth.admin.updateUserById(userId, { ban_duration: "none" });
  if (error) throw new Error(`Could not lift the sign-in ban: ${error.message}`);
  await changeMembership(stores, userId, { status: "active" });
}

export async function grantPeopleManage(stores: Stores, email: string) {
  return stores.provisioner.grant(await requireAccount(stores.admin, email));
}

export async function revokePeopleManage(stores: Stores, email: string) {
  return stores.provisioner.revoke(await requireAccount(stores.admin, email));
}

/**
 * Ends every session of an account, so a session that passed the second factor before a reset
 * cannot outlive it. The Supabase admin API signs out only with the user's own token, so this
 * calls a database function that only the secret key may run.
 */
async function endSessions(admin: SupabaseClient, userId: string): Promise<void> {
  const { error } = await admin.rpc("end_user_sessions", { target_user_id: userId });
  if (error) throw new Error(`Could not end the sessions; run the reset again: ${error.message}`);
}

/** How many times the reset lists and removes factors before it gives up. */
const maxFactorRounds = 5;

async function listFactors(admin: SupabaseClient, userId: string) {
  const { data, error } = await admin.auth.admin.mfa.listFactors({ userId });
  if (error) throw new Error(`Could not list the authenticators: ${error.message}`);
  return data.factors;
}

async function listFactorIds(admin: SupabaseClient, userId: string): Promise<string[]> {
  return (await listFactors(admin, userId)).map((factor) => factor.id);
}

async function setBan(admin: SupabaseClient, userId: string, duration: string): Promise<void> {
  const { error } = await admin.auth.admin.updateUserById(userId, { ban_duration: duration });
  if (error)
    throw new Error(`Could not change the sign-in ban; run the reset again: ${error.message}`);
}

/**
 * Resets the authenticator of an HR member who lost it, in this order:
 * - a "requested" audit event, written in the same transaction that re-checks both members,
 *   listing the factors found, before anything is removed, so a reset that fails part way is
 *   still on record; that transaction also empties the trust registry entry and sets resetAt,
 *   plus a password expiry with expirePassword, so a reset that stops part way already counts;
 * - the account is banned, so it cannot sign in again while its factors go;
 * - their sessions end, so nobody signed in can enrol a new factor during the reset;
 * - their factors are removed, then listed again and removed until none remain;
 * - the ban is set from the membership's status at that moment: a disabled membership stays
 *   banned as disable leaves it, any other is unbanned. Reading the status now, not a snapshot,
 *   means a rerun after a failure restores the same way, and an enable that lands meanwhile only
 *   unbans an account that has no factor and an empty registry entry;
 * - a "completed" event with the number removed, and a reset grant whose code is returned once.
 * A rerun writes its own events. The operator is declared on the command line, for attribution
 * only; null is accepted only for the sole active HR member.
 */
export async function resetAuthenticator(
  stores: Stores,
  targetEmail: string,
  operatorEmail: string | undefined,
  { expirePassword = false }: { expirePassword?: boolean } = {},
): Promise<{ factorsRemoved: number; enrolmentCode?: string }> {
  const target = await requireAccount(stores.admin, targetEmail);
  const operator = operatorEmail ? await requireAccount(stores.admin, operatorEmail) : null;
  const requestId = randomUUID();
  let factorIds = await listFactorIds(stores.admin, target);
  // The registry entry is emptied in this same transaction, before anything below can fail.
  await stores.provisioner.authenticatorReset(target, operator, {
    stage: "requested",
    requestId,
    factorIds,
    expirePassword,
  });

  await setBan(stores.admin, target, disabledBanDuration);
  await (stores.endSessions ?? ((id) => endSessions(stores.admin, id)))(target);
  let factorsRemoved = 0;
  for (let round = 0; factorIds.length > 0; round += 1) {
    if (round >= maxFactorRounds) {
      throw new Error("Authenticators keep appearing during the reset; run it again.");
    }
    for (const id of factorIds) {
      const { error } = await stores.admin.auth.admin.mfa.deleteFactor({ id, userId: target });
      if (error) {
        throw new Error(`Could not remove an authenticator; run the reset again: ${error.message}`);
      }
      factorsRemoved += 1;
    }
    factorIds = await listFactorIds(stores.admin, target);
  }
  const status = (await stores.provisioner.findMembership(target))?.status;
  await setBan(stores.admin, target, status === "disabled" ? disabledBanDuration : "none");
  const { enrolmentCode } = await stores.provisioner.authenticatorReset(target, operator, {
    stage: "completed",
    requestId,
    factorsRemoved,
  });
  return { factorsRemoved, ...(enrolmentCode ? { enrolmentCode } : {}) };
}

/**
 * Issues a bootstrap enrolment code to an active HR member with no trusted authenticator. Auth's
 * verified factors are passed to the provisioner, which refuses when one of them is in the trust
 * registry; a registry id whose factor is gone does not block the code.
 */
export async function issueBootstrapGrant(
  stores: Stores,
  targetEmail: string,
  operatorEmail: string | undefined,
): Promise<{ enrolmentCode: string }> {
  const target = await requireAccount(stores.admin, targetEmail);
  const operator = operatorEmail ? await requireAccount(stores.admin, operatorEmail) : null;
  const verified = (await listFactors(stores.admin, target))
    .filter((factor) => factor.status === "verified")
    .map((factor) => factor.id);
  return stores.provisioner.enrolmentGrant(target, operator, verified);
}

/** The margin after a reset that the session rule gives tokens (policy.ts); a test pins the two. */
export const resetMarginMs = 5_000;

/** Where the command shows its summary and reads the operator's answers; tests pass their own. */
export type Terminal = { show(text: string): void; ask(question: string): Promise<string> };

/** The process's terminal, or null when stdin or stdout is not one (a pipe, a script, a job). */
export function processTerminal(): Terminal | null {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  return {
    show: (text) => process.stdout.write(`${text}\n`),
    async ask(question) {
      const lines = createInterface({ input: process.stdin, output: process.stdout });
      // Ctrl-D, or the input ending, closes the interface: that is no answer, never a hang.
      const closed = new Promise<never>((_, reject) => {
        lines.once("close", () => reject(new Error("The input closed.")));
      });
      closed.catch(() => undefined);
      try {
        return await Promise.race([lines.question(question), closed]);
      } finally {
        lines.close();
      }
    },
  };
}

export const declaration =
  "The member told me, outside this system, that they set up this authenticator at the time shown above.";

type Factor = { id: string; factor_type: string; status: string; created_at: string };

const refuse = (reason: string): never => {
  throw new Error(`Not confirmed: ${reason} Nothing changed.`);
};
const resetInstead = " Use reset-authenticator instead.";

/** The one factor Auth's facts allow to be confirmed, or a refusal that names the fact. */
function onlyFactor(factors: Factor[], context: EnrolmentContext): Factor {
  const verified = factors.filter((factor) => factor.status === "verified");
  const trusted = new Set(context.trust?.trustedFactorIds ?? []);
  if (verified.some((factor) => trusted.has(factor.id))) {
    refuse(`the account already has a trusted authenticator.${resetInstead}`);
  }
  if (verified.length === 0) {
    refuse(
      "the member hasn't finished setting up the app. They finish on the setup page or, if their " +
        "code expired or was replaced, you issue a new one with enrolment-grant.",
    );
  }
  if (verified.length !== 1 || verified[0].factor_type !== "totp") {
    refuse(`the account needs exactly one verified authenticator, an app code.${resetInstead}`);
  }
  const factor = verified[0];
  const resetAt = context.trust?.resetAt;
  if (resetAt && !(Date.parse(factor.created_at) > resetAt.getTime() + resetMarginMs)) {
    refuse("the authenticator was created before the last reset.");
  }
  return factor;
}

/** How long ago a time was, in whole minutes, hours or days, for the operator to judge. */
function ago(at: Date, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - at.getTime()) / 60_000));
  if (minutes < 60) return `${minutes} minute(s) ago`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)} hour(s) ago`;
  return `${Math.floor(minutes / 1440)} day(s) ago`;
}

/**
 * What the operator sees before the questions. The use is shown only when it names this factor;
 * the issuer is the account id the grant records (resolving it to an email would need another
 * Auth read), or "none (bootstrap)".
 */
function summary(email: string, factor: Factor, context: EnrolmentContext, setUp: boolean) {
  const { grant, use } = context;
  const issuer = grant?.issuedBy === "none" ? "none (bootstrap)" : `account ${grant?.issuedBy}`;
  return [
    `Set up through the app with a one-time code: ${setUp ? "yes" : "no"}`,
    `Member: ${email}`,
    `Authenticator: ${factor.id}, created ${factor.created_at}`,
    use?.factorId === factor.id
      ? `App setup: ${use.usedAt.toISOString()}, ${ago(use.usedAt)}`
      : "App setup: none names this authenticator",
    grant
      ? `Newest code: ${grant.reason}, issued by ${issuer}, ${grant.createdAt.toISOString()}`
      : "Newest code: none",
  ].join("\n");
}

/**
 * confirm-enrolment: only after an operator confirms it does the app
 * trust an HR member's new authenticator; nothing in the web process can.
 *
 * It confirms only an account with no trusted factor and exactly one verified factor, a TOTP one,
 * created after the last reset (with the session rule's margin). Auth lets any signed-in session
 * enrol a factor, so a password alone could plant one: the factor must also have been set up
 * through the app with the account's newest code (setupRefusal), which the provisioner checks
 * again in the transaction that writes the trust. The operator retypes the email and answers yes
 * at the terminal; no flag skips that, and with no terminal the command refuses before reading
 * anything. The output never holds a code or a secret, and never the factor's name, which anyone
 * can copy.
 */
export async function confirmEnrolment(
  stores: Stores,
  targetEmail: string,
  operatorEmail: string | undefined,
): Promise<string> {
  const terminal = stores.terminal;
  if (!terminal) {
    throw new Error(
      "confirm-enrolment needs a terminal: run it yourself, in an interactive shell.",
    );
  }
  const email = assertSyntheticEmail(targetEmail);
  const target = await findUserIdByEmail(stores.admin, email);
  const operator = operatorEmail ? await findUserIdByEmail(stores.admin, operatorEmail) : null;
  const context = await stores.provisioner.enrolmentContext(target);
  const { data, error } = await stores.admin.auth.admin.mfa.listFactors({ userId: target });
  if (error) throw new Error(`Could not list the authenticators: ${error.message}`);
  const factor = onlyFactor(data.factors as Factor[], context);
  const factorCreatedAt = new Date(factor.created_at);
  const refusal = setupRefusal(context, factor.id, factorCreatedAt);
  terminal.show(summary(email, factor, context, refusal === null));
  if (refusal) refuse(`the authenticator was not set up through the app: ${refusal}`);

  // An interrupted question (Ctrl-D, say) is no answer.
  const ask = (question: string) =>
    terminal.ask(question).catch(() => refuse("no answer was given."));
  const typed = await ask("Type the member's email address again: ");
  if (typed.trim().toLowerCase() !== email) refuse("the email typed does not match.");
  const answer = await ask(`${declaration} Type yes if this is true: `);
  if (answer.trim().toLowerCase() !== "yes") refuse("the answer was not yes.");

  const { bootstrap } = await stores.provisioner.confirmEnrolment(target, operator, {
    factorId: factor.id,
    factorCreatedAt,
    version: context.trust?.version ?? null,
  });
  return (
    `Confirmed authenticator ${factor.id} for ${email}; they can reload the page or sign in ` +
    `again to reach the HR pages. ${bootstrap ? "Recorded as a bootstrap, with operator none." : "The operator is recorded as declared, for attribution only."}`
  );
}

/** How a printed code reads; the command's output is its only copy. */
const showCode = (code: string) =>
  ` Their enrolment code, valid for 4 hours and shown only now: ${code}`;

/** Reads positional arguments and --name value options. --root and --expire-password are flags. */
export function parseArguments(args: string[]) {
  const positional: string[] = [];
  const options: Record<string, string | true> = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
    } else if (arg === "--root" || arg === "--expire-password") {
      options[arg.slice(2)] = true;
    } else {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
      options[arg.slice(2)] = value;
      index += 1;
    }
  }
  return { positional, options };
}

const usage =
  "Usage: ensure-person, invite, create, role, grant, revoke, disable, enable, " +
  "move-permissions, reset-authenticator, enrolment-grant or confirm-enrolment; see the comment at the top of provisioning.ts.";

/** The options each command accepts; any other is refused, so a typo is never dropped silently. */
const commandOptions: Record<string, readonly string[]> = {
  "ensure-person": ["given", "family", "title", "department", "location", "manager", "root"],
  invite: ["person"],
  create: ["person"],
  role: ["reassign-to"],
  disable: ["reassign-to"],
  "reset-authenticator": ["operator", "expire-password"],
  "enrolment-grant": ["operator"],
  "confirm-enrolment": ["operator"],
};

export async function runCommand(stores: Stores, args: string[]): Promise<string> {
  const { positional, options } = parseArguments(args);
  const [command, first = "", second = ""] = positional;
  const unknown = Object.keys(options).filter(
    (name) => !(commandOptions[command] ?? []).includes(name),
  );
  if (unknown.length > 0) {
    throw new Error(`Unknown option for ${command ?? "this command"}: --${unknown.join(", --")}.`);
  }
  const option = (name: string) => {
    const value = options[name];
    return typeof value === "string" ? value : undefined;
  };
  const required = (name: string) => {
    const value = option(name);
    if (!value) throw new Error(`--${name} is required.`);
    return value;
  };
  switch (command) {
    case "ensure-person": {
      if (!options.root && !option("manager")) throw new Error("Pass --manager or --root.");
      const { created } = await ensurePersonCommand(stores, {
        employeeNumber: first,
        email: second,
        given: required("given"),
        family: required("family"),
        title: required("title"),
        department: required("department"),
        location: required("location"),
        manager: options.root ? null : required("manager"),
      });
      return created ? `Created person ${first}.` : `Person ${first} already exists; unchanged.`;
    }
    case "invite":
    case "create": {
      const { password, enrolmentCode } = await provisionAccount(stores, {
        email: first,
        role: assertMembershipRole(second),
        person: option("person"),
        invite: command === "invite",
      });
      const made =
        command === "invite"
          ? `Invited ${first} as ${second}. The invitation is in the local email inbox.`
          : `Created ${first} as ${second}.${password ? ` Local password: ${password}` : ""}`;
      return made + (enrolmentCode ? showCode(enrolmentCode) : "");
    }
    case "role":
      await changeRole(stores, first, assertMembershipRole(second), option("reassign-to"));
      return `${first} is now ${second}.`;
    case "grant":
      await grantPeopleManage(stores, first);
      return `${first} may now manage people.`;
    case "revoke":
      await revokePeopleManage(stores, first);
      return `${first} no longer manages people.`;
    case "disable":
      await disableAccount(stores, first, option("reassign-to"));
      return `${first} is disabled.`;
    case "enable":
      await enableAccount(stores, first);
      return `${first} is enabled.`;
    case "move-permissions": {
      const { moved, dropped } = await stores.provisioner.movePermissions();
      return (
        `Moved ${moved} grant(s); dropped ${dropped.length}` +
        `${dropped.length ? ` (accounts ${dropped.join(", ")})` : ""}. ` +
        "Next: npm run data:setup, then grant people.manage to anyone who needs it."
      );
    }
    case "reset-authenticator": {
      const expirePassword = options["expire-password"] === true;
      const { factorsRemoved, enrolmentCode } = await resetAuthenticator(
        stores,
        first,
        option("operator"),
        { expirePassword },
      );
      return (
        `Removed ${factorsRemoved} authenticator(s) of ${first} and ended their sessions; ` +
        "they enrol again with the code below. " +
        (expirePassword
          ? "Within 24 hours they may choose a new password once from a password reset link. "
          : "") +
        "The operator is recorded as declared, for attribution only." +
        (enrolmentCode ? showCode(enrolmentCode) : "")
      );
    }
    case "enrolment-grant": {
      const { enrolmentCode } = await issueBootstrapGrant(stores, first, option("operator"));
      return `Issued a new enrolment code for ${first}; any earlier code no longer works.${showCode(enrolmentCode)}`;
    }
    case "confirm-enrolment":
      return confirmEnrolment(stores, first, option("operator"));
    default:
      throw new Error(usage);
  }
}

/** The only settings a provisioning command uses. */
const commandKeys = {
  SUPABASE_URL: ".env.local",
  SUPABASE_SECRET_KEY: ".env.local",
  MONGODB_DATABASE: ".env.local",
  MONGODB_PROVISIONER_URL: ".env.data",
} as const;

/**
 * One key's value in an env file: matching surrounding quotes are removed, as dotenv does, and a key
 * that appears twice is refused, since the command and the application could read different
 * values. The value is never part of an error.
 */
function fileValue(text: string, key: string, file: string): string | undefined {
  const matches = [...text.matchAll(new RegExp(`^\\s*(?:export\\s+)?${key}=(.*)$`, "gm"))];
  if (matches.length > 1) throw new Error(`${key} appears more than once in ${file}.`);
  const raw = matches[0]?.[1]?.trim();
  if (!raw) return undefined;
  const quoted = /^(["'])(.*)\1$/.exec(raw);
  return quoted ? quoted[2] : raw;
}

/**
 * Reads exactly the four settings a command needs: from the process environment when set, else
 * from .env.local (Supabase and the database name) or .env.data (the provisioner URL). Files are
 * parsed here rather than loaded, so the other passwords in them never enter the process.
 */
export function commandEnvironment(
  directory: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): Record<keyof typeof commandKeys, string | undefined> {
  const texts = new Map<string, string>();
  const text = (file: string) => {
    if (!texts.has(file)) {
      const path = join(directory, file);
      texts.set(file, existsSync(path) ? readFileSync(path, "utf8") : "");
    }
    return texts.get(file)!;
  };
  const settings = {} as Record<keyof typeof commandKeys, string | undefined>;
  for (const [key, file] of Object.entries(commandKeys) as [keyof typeof commandKeys, string][]) {
    settings[key] = env[key] || fileValue(text(file), key, file);
  }
  return settings;
}

/** The stores a command writes, from the four settings; close() ends the MongoDB connection. */
export function openStores(
  env: Record<keyof typeof commandKeys, string | undefined>,
): Stores & { close(): Promise<void> } {
  const admin = createAdminClient(env);
  const provisioner = openProvisioner(env);
  return { admin, provisioner, close: () => provisioner.close() };
}

async function main(args: string[]): Promise<void> {
  const stores = openStores(commandEnvironment());
  try {
    console.log(await runCommand({ ...stores, terminal: processTerminal() }, args));
  } finally {
    await stores.close();
  }
}

// The entry check works on every Node 24 (import.meta.main needs 24.2).
const isEntryPoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
