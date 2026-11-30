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
 *   npm run auth:provision -- reset-authenticator <email> --operator <email>
 *
 * reset-authenticator removes an HR member's MFA factors and ends their sessions (their refresh
 * tokens go with them), so they enrol again at the next sign-in. An access token already issued
 * can still be used until it expires; T10 records that window. --operator names the HR member who
 * asked for the reset; anyone running the command can name anyone, so the audit event records it
 * as declared, for attribution only.
 *
 * The first HR member of a freshly seeded database: the seed has a root person and no accounts, so
 * attach the account to that person and grant it, `create <email> hr --person <root's number>`
 * then `grant <email>`. Everyone else follows: ensure-person under an existing manager, create or
 * invite, and grant for HR members who manage people.
 *
 * Until the session reads MongoDB (T6b), memberships live in PostgreSQL too. The store the session
 * reads is narrowed first and widened last: a disable or demotion changes PostgreSQL, then
 * MongoDB, then bans in Supabase; an invite, create, enable or promotion runs Supabase, MongoDB,
 * then PostgreSQL. A failure part way therefore leaves the account with no more access than
 * before, and rerunning the command finishes it.
 *
 * Only synthetic example.com addresses are accepted.
 */
import { randomBytes } from "node:crypto";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { openProvisioner, type Provisioner } from "../data/internal/provisioner/provisioner";

/** The PostgreSQL membership roles, used by the fixtures until T6a5 moves them to MongoDB. */
export type ProvisionedRole = "employee" | "hr";

const roles: readonly string[] = ["employee", "hr"];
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

export function assertRole(role: string): ProvisionedRole {
  if (!roles.includes(role)) {
    throw new Error(`Role must be one of: ${roles.join(", ")}.`);
  }
  return role as ProvisionedRole;
}

async function setMembership(
  admin: SupabaseClient,
  userId: string,
  role: ProvisionedRole,
  status: "active" | "disabled",
): Promise<void> {
  const { error } = await admin.rpc("provision_membership", {
    target_user_id: userId,
    // PostgreSQL stores the HR role as "hr_admin" until its membership table is retired.
    new_role: role === "hr" ? "hr_admin" : role,
    new_status: status,
  });
  if (error) throw new Error(`Could not update the membership: ${error.message}`);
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

/** Creates the account and sends an invitation email, through which the user chooses a password. */
export async function inviteMember(
  admin: SupabaseClient,
  email: string,
  role: ProvisionedRole,
): Promise<string> {
  const { data, error } = await admin.auth.admin.inviteUserByEmail(assertSyntheticEmail(email));
  if (error) throw new Error(`Could not invite the user: ${error.message}`);

  await setMembership(admin, data.user.id, role, "active");
  return data.user.id;
}

/** Creates a confirmed account with a generated password, for local demonstrations and tests. */
export async function createMember(
  admin: SupabaseClient,
  email: string,
  role: ProvisionedRole | null,
  password: string = randomBytes(18).toString("base64url"),
): Promise<{ userId: string; password: string }> {
  const { data, error } = await admin.auth.admin.createUser({
    email: assertSyntheticEmail(email),
    password,
    email_confirm: true,
  });
  if (error) throw new Error(`Could not create the user: ${error.message}`);

  if (role) await setMembership(admin, data.user.id, role, "active");
  return { userId: data.user.id, password };
}

/** Sets an active membership with the given role and lifts any sign-in ban. */
export async function grantMembership(
  admin: SupabaseClient,
  userId: string,
  role: ProvisionedRole,
): Promise<void> {
  await setMembership(admin, userId, role, "active");

  const { error } = await admin.auth.admin.updateUserById(userId, { ban_duration: "none" });
  if (error) throw new Error(`Could not lift the sign-in ban: ${error.message}`);
}

/**
 * Disables the membership, which removes access on the user's next request, and bans the account
 * so it can neither sign in nor refresh its session.
 */
export async function disableMember(admin: SupabaseClient, userId: string): Promise<void> {
  await setMembership(admin, userId, "employee", "disabled");

  const { error } = await admin.auth.admin.updateUserById(userId, {
    ban_duration: disabledBanDuration,
  });
  if (error) throw new Error(`Could not ban the account: ${error.message}`);
}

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

/** PostgreSQL knows employee and hr only; a manager is an employee there. */
const postgresRole = (role: MembershipRole): ProvisionedRole => (role === "hr" ? "hr" : "employee");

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
 * Creates (or invites) the account for a person, then its membership in MongoDB, then in
 * PostgreSQL, the store the session reads, last. A rerun finds the account by email instead of
 * creating a second one, and the membership steps are idempotent.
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
  let password: string | undefined;
  if (!userId) {
    if (input.invite) {
      const { data, error } = await admin.auth.admin.inviteUserByEmail(email);
      if (error) throw new Error(`Could not invite the user: ${error.message}`);
      userId = data.user.id;
    } else {
      ({ userId, password } = await createMember(admin, email, null));
    }
  }
  await provisioner.setMembership(userId, {
    personId: person.personId,
    role: input.role,
    status: "active",
  });
  await setMembership(admin, userId, postgresRole(input.role), "active");
  return { userId, ...(password ? { password } : {}) };
}

/**
 * Changes a membership in both stores. A change that removes access from the session's view
 * (disabling, or leaving hr) narrows PostgreSQL first; if MongoDB then refuses, PostgreSQL is put
 * back as it was. Any other change runs MongoDB first and PostgreSQL last.
 */
async function changeMembership(
  { admin, provisioner }: Stores,
  userId: string,
  change: { role?: MembershipRole; status?: "active" | "disabled"; reassignTo?: string },
): Promise<void> {
  const before = await provisioner.findMembership(userId);
  if (!before) throw new Error("This account has no membership; run create or invite first.");
  const after = { role: change.role ?? before.role, status: change.status ?? before.status };
  const reassignTo = change.reassignTo ? await personId(provisioner, change.reassignTo) : undefined;
  const mongo = () =>
    provisioner.setMembership(userId, {
      ...(change.role ? { role: change.role } : {}),
      ...(change.status ? { status: change.status } : {}),
      ...(reassignTo ? { reassignTo } : {}),
    });
  const narrows =
    (before.status === "active" && after.status === "disabled") ||
    (postgresRole(before.role) === "hr" && postgresRole(after.role) !== "hr");
  if (!narrows) {
    await mongo();
    await setMembership(admin, userId, postgresRole(after.role), after.status);
    return;
  }
  await setMembership(admin, userId, postgresRole(after.role), after.status);
  try {
    await mongo();
  } catch (error) {
    // MongoDB refused (revoke first, reports need a manager...): undo the narrowing, so the two
    // stores agree again. If that fails too, the account is left with less access, not more.
    await setMembership(admin, userId, postgresRole(before.role), before.status);
    throw error;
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

/** Narrows PostgreSQL, then MongoDB, then bans the account in Supabase. */
export async function disableAccount(
  stores: Stores,
  email: string,
  reassignTo?: string,
): Promise<void> {
  const userId = await requireAccount(stores.admin, email);
  await changeMembership(stores, userId, { status: "disabled", reassignTo });
  const { error } = await stores.admin.auth.admin.updateUserById(userId, {
    ban_duration: disabledBanDuration,
  });
  if (error) throw new Error(`Disabled, but the ban failed; run disable again: ${error.message}`);
}

/** Lifts the ban, then re-activates MongoDB, then PostgreSQL. */
export async function enableAccount(stores: Stores, email: string): Promise<void> {
  const userId = await requireAccount(stores.admin, email);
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
  if (error) {
    throw new Error(
      `Removed the authenticators, but could not end the sessions; run the reset again: ${error.message}`,
    );
  }
}

/**
 * Resets the authenticator of an HR member who lost it (owner default 1): their MFA factors are
 * deleted and their sessions ended, so they enrol again at the next sign-in. The operator is the
 * HR member who asked for it, as declared on the command line; it is recorded for attribution
 * only, since whoever runs the command can name anyone. Both must be active HR members, and not
 * the same one. A failure after the deletion is reported; running the command again is safe.
 */
export async function resetAuthenticator(
  stores: Stores,
  targetEmail: string,
  operatorEmail: string,
): Promise<{ factorsRemoved: number }> {
  const target = await requireAccount(stores.admin, targetEmail);
  const operator = await requireAccount(stores.admin, operatorEmail);
  await stores.provisioner.authenticatorReset(target, operator);

  const { data, error } = await stores.admin.auth.admin.mfa.listFactors({ userId: target });
  if (error) throw new Error(`Could not list the authenticators: ${error.message}`);
  let factorsRemoved = 0;
  for (const factor of data.factors) {
    const { error: deleteError } = await stores.admin.auth.admin.mfa.deleteFactor({
      id: factor.id,
      userId: target,
    });
    if (deleteError) {
      throw new Error(
        `Could not remove an authenticator; run the reset again: ${deleteError.message}`,
      );
    }
    factorsRemoved += 1;
  }
  await (stores.endSessions ?? ((id) => endSessions(stores.admin, id)))(target);
  await stores.provisioner.authenticatorReset(target, operator, factorsRemoved);
  return { factorsRemoved };
}

/** Reads positional arguments and --name value options. --root is a flag. */
export function parseArguments(args: string[]) {
  const positional: string[] = [];
  const options: Record<string, string | true> = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
    } else if (arg === "--root") {
      options.root = true;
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

export async function runCommand(stores: Stores, args: string[]): Promise<string> {
  const { positional, options } = parseArguments(args);
  const [command, first = "", second = ""] = positional;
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
      const { factorsRemoved } = await resetAuthenticator(stores, first, required("operator"));
      return (
        `Removed ${factorsRemoved} authenticator(s) of ${first} and ended their sessions; ` +
        "they enrol again at the next sign-in. An access token already issued lasts until it " +
        "expires. The operator is recorded as declared, for attribution only."
      );
    }
    default:
      throw new Error(usage);
  }
}

async function main(args: string[]): Promise<void> {
  const provisioner = openProvisioner();
  try {
    console.log(await runCommand({ admin: createAdminClient(), provisioner }, args));
  } finally {
    await provisioner.close();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
