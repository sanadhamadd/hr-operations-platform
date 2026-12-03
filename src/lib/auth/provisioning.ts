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
 *   npm run auth:provision -- reset-authenticator <email> --operator <email> [--expire-password]
 *
 * reset-authenticator first empties the member's trust registry entry and records the reset, so
 * no factor and no earlier token counts for HR access from then on; then it ends their sessions
 * (their refresh tokens go with them) and removes their MFA factors until none remain, so they
 * enrol again at the next sign-in. Until they do, they cannot change their password, unless
 * --expire-password was given: then, within 24 hours, they may choose one once from a password
 * reset link. --operator names the HR member who asked for the reset; anyone running the command
 * can name anyone, so the audit event records it as declared, for attribution only.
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
 *   Supabase ends the sessions and removes the factors, MongoDB records the outcome.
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
import { fileURLToPath } from "node:url";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import {
  openProvisioner,
  ProvisioningError,
  type Provisioner,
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

export { ProvisioningError };

export type Stores = {
  admin: SupabaseClient;
  provisioner: Provisioner;
  /** Ends every session of an account; replaceable in tests. */
  endSessions?: (userId: string) => Promise<void>;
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
): Promise<{ userId: string; password?: string }> {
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
  // Re-running create or invite never re-activates a disabled account (Hunter T6a4 L3).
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
  try {
    await provisioner.setMembership(userId, {
      personId: person.personId,
      role: input.role,
      status: "active",
    });
  } catch (error) {
    if (named(error)) throw error;
    throw new Error("MongoDB did not confirm the membership. Run the command again.", {
      cause: error,
    });
  }
  return { userId, ...(password ? { password } : {}) };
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
 * once rather than when its access token expires (A's T6b2b note 2). The ban and the session
 * ending are applied even when the membership step failed (no membership, or an unknown outcome),
 * and every failure is reported together (Hunter T6b2c 8); a named refusal changes nothing.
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

async function listFactorIds(admin: SupabaseClient, userId: string): Promise<string[]> {
  const { data, error } = await admin.auth.admin.mfa.listFactors({ userId });
  if (error) throw new Error(`Could not list the authenticators: ${error.message}`);
  return data.factors.map((factor) => factor.id);
}

/**
 * Resets the authenticator of an HR member who lost it (owner default 1), in this order:
 * - a "requested" audit event, written in the same transaction that re-checks both members,
 *   listing the factors found, before anything is removed, so a reset that fails part way is
 *   still on record; that transaction also empties the trust registry entry and sets resetAt,
 *   plus a password expiry with expirePassword, so a reset that stops part way already counts;
 * - their sessions end, so nobody signed in can enrol a new factor during the reset;
 * - their factors are removed, then listed again and removed until none remain (Hunter T6a4 M2);
 * - a "completed" event with the number removed.
 * A rerun writes its own events. The operator is declared on the command line, for attribution
 * only. Afterwards the member enrols again at the next sign-in; controlling that first enrolment
 * belongs to T10.
 */
export async function resetAuthenticator(
  stores: Stores,
  targetEmail: string,
  operatorEmail: string,
  { expirePassword = false }: { expirePassword?: boolean } = {},
): Promise<{ factorsRemoved: number }> {
  const target = await requireAccount(stores.admin, targetEmail);
  const operator = await requireAccount(stores.admin, operatorEmail);
  const requestId = randomUUID();
  let factorIds = await listFactorIds(stores.admin, target);
  // The registry entry is emptied in this same transaction, before anything below can fail.
  await stores.provisioner.authenticatorReset(target, operator, {
    stage: "requested",
    requestId,
    factorIds,
    expirePassword,
  });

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
  await stores.provisioner.authenticatorReset(target, operator, {
    stage: "completed",
    requestId,
    factorsRemoved,
  });
  return { factorsRemoved };
}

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
  "move-permissions or reset-authenticator; see the comment at the top of provisioning.ts.";

/** The options each command accepts; any other is refused, so a typo is never dropped silently. */
const commandOptions: Record<string, readonly string[]> = {
  "ensure-person": ["given", "family", "title", "department", "location", "manager", "root"],
  invite: ["person"],
  create: ["person"],
  role: ["reassign-to"],
  disable: ["reassign-to"],
  "reset-authenticator": ["operator", "expire-password"],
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
      const { password } = await provisionAccount(stores, {
        email: first,
        role: assertMembershipRole(second),
        person: option("person"),
        invite: command === "invite",
      });
      return command === "invite"
        ? `Invited ${first} as ${second}. The invitation is in the local email inbox.`
        : `Created ${first} as ${second}.${password ? ` Local password: ${password}` : ""}`;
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
      const { factorsRemoved } = await resetAuthenticator(stores, first, required("operator"), {
        expirePassword,
      });
      return (
        `Removed ${factorsRemoved} authenticator(s) of ${first} and ended their sessions; ` +
        "they enrol again at the next sign-in. " +
        (expirePassword
          ? "Within 24 hours they may choose a new password once from a password reset link. "
          : "") +
        "The operator is recorded as declared, for attribution only."
      );
    }
    default:
      throw new Error(usage);
  }
}

/** The only settings a provisioning command uses (Hunter T6a4 L4). */
const commandKeys = {
  SUPABASE_URL: ".env.local",
  SUPABASE_SECRET_KEY: ".env.local",
  MONGODB_DATABASE: ".env.local",
  MONGODB_PROVISIONER_URL: ".env.data",
} as const;

/**
 * One key's value in an env file: matching surrounding quotes are removed, as dotenv does, and a key
 * that appears twice is refused, since the command and the application could read different values
 * (Hunter T6a5 L2). The value is never part of an error.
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
    console.log(await runCommand(stores, args));
  } finally {
    await stores.close();
  }
}

// The entry check works on every Node 24 (import.meta.main needs 24.2; Hunter T6a4 L2).
const isEntryPoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
