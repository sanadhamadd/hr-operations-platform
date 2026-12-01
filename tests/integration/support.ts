import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, expect, inject, vi } from "vitest";

import {
  changeRole,
  createAccount,
  disableAccount,
  enableAccount,
  ensurePersonCommand,
  grantPeopleManage,
  openStores,
  provisionAccount,
  revokePeopleManage,
  type MembershipRole,
} from "@/lib/auth/provisioning";
// The one internal data module the integration helpers may use (eslint.config.mjs): no command
// terminates a person, and tests get no new production surface for it.
import { actingUser, peopleService } from "@/lib/data/internal/privileged/people-service";

// The people service is the one internal module these helpers use (terminatePerson); it is
// server-only, and the marker package refuses to load outside a server bundle.
vi.mock("server-only", () => ({}));

export const appUrl = inject("appUrl");
export const supabaseUrl = inject("supabaseUrl");
export const publishableKey = inject("publishableKey");
export const mailpitUrl = inject("mailpitUrl");
const secretKey = inject("secretKey");
const serverLogPath = inject("serverLogPath");

/**
 * The command line's stores: Supabase with the secret key, and the MongoDB provisioner. Fixtures
 * go through the same functions as `npm run auth:provision`, so every account is written to
 * Supabase, MongoDB and PostgreSQL in the command line's store order.
 */
export const stores = openStores({
  SUPABASE_URL: supabaseUrl,
  SUPABASE_SECRET_KEY: secretKey,
  MONGODB_DATABASE: inject("mongoDatabase"),
  MONGODB_PROVISIONER_URL: inject("provisionerUrl"),
});
export const admin = stores.admin;
afterAll(() => stores.close());

/**
 * The seeded root, who manages every fixture person, and their HR account from global-setup. It is
 * shared by every test file and is the people manager that lets fixtures be revoked and moved, so
 * no test may terminate, demote, disable or revoke it: the helpers below refuse.
 */
const fixtureManager = inject("fixtureManager");
const fixtureHrEmail = inject("fixtureHrEmail");

function assertNotSharedFixture(user: Pick<TestUser, "email">): void {
  if (user.email === fixtureHrEmail) {
    throw new Error("The shared root HR fixture must not be changed; create a user of your own.");
  }
}

/** HR fixtures whose people.manage is revoked before their accounts are deleted. */
const grantedEmails: string[] = [];

const sessionCookieName = `sb-${new URL(supabaseUrl).hostname.split(".")[0]}-auth-token`;

export type HttpResult = {
  status: number;
  location: string | null;
  body: string;
  headers: Headers;
  setCookies: string[];
};

/** Every response body the tests receive, checked for leaked credentials. */
const observedBodies: string[] = [];
// The shared root HR fixture's generated password is checked too (Hunter T6a5 L5).
const testPasswords: string[] = [inject("fixtureHrPassword")].filter(Boolean);

/**
 * A minimal browser: keeps cookies between requests and does not follow redirects, so each
 * response can be checked. Requests go to the real application server.
 */
export class Browser {
  readonly cookies = new Map<string, string>();

  /** The server it talks to: the suite's application, or another one a test starts. */
  constructor(readonly baseUrl: string = appUrl) {}

  clone(): Browser {
    const copy = new Browser(this.baseUrl);
    for (const [name, value] of this.cookies) copy.cookies.set(name, value);
    return copy;
  }

  async request(path: string, init: RequestInit = {}): Promise<HttpResult> {
    const headers = new Headers(init.headers);
    if (this.cookies.size > 0) {
      headers.set(
        "cookie",
        [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      );
    }

    const response = await fetch(new URL(path, this.baseUrl), {
      ...init,
      headers,
      redirect: "manual",
    });
    const setCookies = response.headers.getSetCookie();
    for (const header of setCookies) this.storeCookie(header);

    const body = await response.text();
    observedBodies.push(body);

    return {
      status: response.status,
      location: localLocation(response.headers.get("location"), this.baseUrl),
      body,
      headers: response.headers,
      setCookies,
    };
  }

  get(path: string, headers: Record<string, string> = {}): Promise<HttpResult> {
    return this.request(path, { headers });
  }

  /**
   * Requests a page the way client-side navigation does, returning the React Server Components
   * payload. Next.js first redirects to add its cache-busting parameter, which is followed once.
   */
  async rsc(path: string): Promise<HttpResult> {
    const first = await this.get(path, { rsc: "1" });
    if (first.status === 307 && first.location?.includes("_rsc")) {
      return this.get(first.location, { rsc: "1" });
    }
    return first;
  }

  postForm(
    path: string,
    fields: Record<string, string>,
    origin: string | null = new URL(this.baseUrl).origin,
  ): Promise<HttpResult> {
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
    };
    if (origin) {
      headers.origin = origin;
      headers["sec-fetch-site"] =
        origin === new URL(this.baseUrl).origin ? "same-origin" : "cross-site";
    }
    return this.request(path, { method: "POST", headers, body: new URLSearchParams(fields) });
  }

  hasSession(): boolean {
    return [...this.cookies.keys()].some((name) => name.startsWith(sessionCookieName));
  }

  /** Reads the Supabase session stored in the cookies. */
  readSession(): Record<string, unknown> {
    const chunks = [...this.cookies]
      .filter(([name]) => name === sessionCookieName || name.startsWith(`${sessionCookieName}.`))
      .sort(([a], [b]) => chunkIndex(a) - chunkIndex(b))
      .map(([, value]) => value)
      .join("");
    expect(chunks.startsWith("base64-")).toBe(true);
    return JSON.parse(Buffer.from(chunks.slice("base64-".length), "base64url").toString("utf8"));
  }

  /** Replaces the stored session, as a modified or forged cookie would. */
  writeSession(session: Record<string, unknown>): void {
    for (const name of [...this.cookies.keys()]) {
      if (name.startsWith(sessionCookieName)) this.cookies.delete(name);
    }
    this.cookies.set(
      sessionCookieName,
      `base64-${Buffer.from(JSON.stringify(session)).toString("base64url")}`,
    );
  }

  private storeCookie(header: string): void {
    const [pair, ...attributes] = header.split(";").map((part) => part.trim());
    const separator = pair.indexOf("=");
    const name = pair.slice(0, separator);
    const value = pair.slice(separator + 1);

    const expired = attributes.some((attribute) => {
      const [key, attributeValue = ""] = attribute.split("=");
      if (key.toLowerCase() === "max-age") return Number(attributeValue) <= 0;
      if (key.toLowerCase() === "expires") return Date.parse(attributeValue) <= Date.now();
      return false;
    });

    if (expired || value === "") this.cookies.delete(name);
    else this.cookies.set(name, value);
  }
}

function chunkIndex(name: string): number {
  const suffix = name.slice(sessionCookieName.length + 1);
  return suffix === "" ? -1 : Number(suffix);
}

/** Returns the redirect target as a path when it stays on the application, or the raw value. */
function localLocation(location: string | null, baseUrl: string): string | null {
  if (!location) return null;
  const url = new URL(location, baseUrl);
  return url.origin === new URL(baseUrl).origin ? `${url.pathname}${url.search}` : location;
}

export type TestUser = { userId: string; email: string; password: string };

const createdUserIds: string[] = [];

export function uniqueEmail(label: string): string {
  return `it.${label}.${randomUUID().slice(0, 8)}@example.com`;
}

/** A person for a fixture account, under the seeded root, with the account's email. */
async function placePerson(email: string, label: string): Promise<void> {
  await ensurePersonCommand(stores, {
    employeeNumber: `IT-${randomUUID().slice(0, 8).toUpperCase()}`,
    email,
    given: "Test",
    family: label,
    title: "Test fixture",
    department: "EXE",
    location: "DUB",
    manager: fixtureManager,
  });
}

/**
 * An account through the command line: ensure-person, create, and for hr people.manage. With no
 * role, an account without any membership.
 */
export async function createTestUser(role: MembershipRole | null, label = role ?? "none") {
  const email = uniqueEmail(label.replace("_", "-"));
  let created: { userId: string; password?: string };
  if (role === null) {
    created = await createAccount(admin, email);
  } else {
    await placePerson(email, label);
    created = await provisionAccount(stores, { email, role, invite: false });
    if (role === "hr") {
      await grantPeopleManage(stores, email);
      grantedEmails.push(email);
    }
  }
  const { userId, password = "" } = created;
  createdUserIds.push(userId);
  if (password) testPasswords.push(password);
  return { userId, email, password } satisfies TestUser;
}

/** Invites an account through the command line, as `invite <email> <role>` does. */
export async function inviteTestUser(email: string, role: MembershipRole): Promise<string> {
  await placePerson(email, "invited");
  const { userId } = await provisionAccount(stores, { email, role, invite: true });
  createdUserIds.push(userId);
  return userId;
}

/** Disables through the command line; an hr fixture's grant is revoked first, as it must be. */
export async function disableTestUser(user: Pick<TestUser, "email">): Promise<void> {
  assertNotSharedFixture(user);
  await revokePeopleManage(stores, user.email);
  await disableAccount(stores, user.email);
}

/** Changes the role through the command line, revoking people.manage first when leaving hr. */
export async function setTestRole(user: Pick<TestUser, "email">, role: MembershipRole) {
  assertNotSharedFixture(user);
  if (role !== "hr") await revokePeopleManage(stores, user.email);
  await changeRole(stores, user.email, role);
}

/**
 * Disables only the membership in MongoDB, which decides access, leaving the Supabase account and
 * its sessions alone, so a test can show the record alone refuses the next request. An hr
 * fixture's grant is revoked first, as the rules require.
 */
export async function disableMembershipOnly(user: TestUser): Promise<void> {
  assertNotSharedFixture(user);
  await revokePeopleManage(stores, user.email);
  await stores.provisioner.setMembership(user.userId, { status: "disabled" });
}

/**
 * Terminates the person behind an account through the people service, acting as the shared root
 * HR fixture, so the real rules apply and an audit event is written. Its people.manage grant is
 * revoked first, through the command line, as the rules require. The shared root fixture itself
 * is refused. `version` is the person's current record version, which the caller reads exactly
 * (Hunter T6b2b L4); a stale one fails with "conflict" rather than being guessed.
 */
export async function terminatePerson(
  user: Pick<TestUser, "email">,
  version: number,
  leftOn = new Date(),
): Promise<void> {
  assertNotSharedFixture(user);
  await revokePeopleManage(stores, user.email);
  const person = await stores.provisioner.findPerson({ workEmail: user.email });
  const root = await stores.provisioner.findPerson({ employeeNumber: fixtureManager });
  if (!person || !root?.authUserId) throw new Error("terminatePerson needs a seeded person.");
  const service = peopleService({
    MONGODB_PEOPLE_ADMIN_URL: inject("peopleAdminUrl"),
    MONGODB_DATABASE: inject("mongoDatabase"),
  });
  await service.updatePerson(actingUser({ userId: root.authUserId }), person.personId, version, {
    employmentStatus: "terminated",
    leftOn,
  });
}

export async function enableTestUser(user: Pick<TestUser, "email">): Promise<void> {
  await enableAccount(stores, user.email);
}

export function trackUser(userId: string, password?: string): void {
  createdUserIds.push(userId);
  if (password) testPasswords.push(password);
}

export async function deleteTestUsers(): Promise<void> {
  // Grants first, through the provisioner, so no account is deleted while it holds one. The
  // shared root HR fixture is never in this list.
  for (const email of grantedEmails.splice(0)) await revokePeopleManage(stores, email);
  for (const userId of createdUserIds.splice(0)) {
    await admin.auth.admin.deleteUser(userId);
  }
}

/** A membership as one store holds it, in that store's own role names; null for none. */
export type StoredMembership = { role: string; status: "active" | "disabled" } | null;

export type SeedOptions = {
  label: string;
  /** PostgreSQL's membership, in its role names (employee, hr_admin). */
  postgres: StoredMembership;
  /** MongoDB's membership; peopleManage adds the people.manage grant. */
  mongo: (StoredMembership & { peopleManage?: boolean }) | null;
};

/**
 * An account written to PostgreSQL and MongoDB directly, each in its own terms, for the membership
 * contract suite. It does not go through the command line's store order on purpose: the suite
 * must be able to seed any combination, including ones the command line never writes. Disabled
 * memberships are not banned in Supabase, so the membership decision is what gets tested.
 */
export async function seedBoth({ label, postgres, mongo }: SeedOptions): Promise<TestUser> {
  const email = uniqueEmail(label);
  const { userId, password } = await createAccount(admin, email);
  createdUserIds.push(userId);
  testPasswords.push(password);

  if (postgres) {
    const { error } = await admin.rpc("provision_membership", {
      target_user_id: userId,
      new_role: postgres.role,
      new_status: postgres.status,
    });
    if (error) throw new Error(`Could not seed PostgreSQL: ${error.message}`);
  }
  if (mongo) {
    await placePerson(email, label);
    const person = await stores.provisioner.findPerson({ workEmail: email });
    if (!person) throw new Error("The seeded person was not found.");
    await stores.provisioner.setMembership(userId, {
      personId: person.personId,
      role: mongo.role as MembershipRole,
      status: mongo.status,
    });
    if (mongo.peopleManage) {
      await stores.provisioner.grant(userId);
      grantedEmails.push(email);
    }
  }
  return { userId, email, password };
}

/** PostgreSQL's role names in the application's terms; used by the contract suite alone. */
export const fromPostgres: Record<string, string> = { hr_admin: "hr", employee: "employee" };

/** A membership in the application's terms, whichever store it came from. */
export type AppMembership = { role: string; status: "active" | "disabled" } | null;

export function postgresInAppTerms(postgres: StoredMembership): AppMembership {
  return postgres
    ? { role: fromPostgres[postgres.role] ?? postgres.role, status: postgres.status }
    : null;
}

/**
 * A contract account with one sign-in, made outside the application with the publishable key and
 * reused for every read and request (Hunter T6b1 L3), so the suite stays well under the Auth
 * server's sign-in limit. Refused accounts get a real session this way too.
 */
export type SignedInAccount = { user: TestUser; client: SupabaseClient; session: Session };

export async function signInOnce(user: TestUser): Promise<SignedInAccount> {
  const client = publicClient();
  const { data, error } = await client.auth.signInWithPassword({
    email: user.email,
    password: user.password,
  });
  if (error || !data.session) throw new Error(`Could not sign in: ${error?.message}`);
  return { user, client, session: data.session };
}

/** The account's PostgreSQL membership, read as the account itself, as the session reads it today. */
export async function postgresMembership({ client }: SignedInAccount): Promise<StoredMembership> {
  const { data, error } = await client.rpc("current_membership");
  if (error) throw new Error(`Could not read the membership: ${error.message}`);
  const rows = data as { role: string; status: "active" | "disabled" }[];
  return rows.length === 1 ? { role: rows[0].role, status: rows[0].status } : null;
}

/** How much access a membership gives: none, the employee portal, or the HR console as well. */
function reach(membership: AppMembership): number {
  if (!membership || membership.status !== "active") return 0;
  return membership.role === "hr" ? 2 : 1;
}

export type Disagreement = {
  email: string;
  /** Which store gives more access; "neither" when they differ without either reaching further. */
  wider: "postgres" | "mongo" | "neither";
};
export type ContractReport = { agree: string[]; disagree: Disagreement[]; mongoOnly: string[] };

/**
 * Whether the two stores agree for the given accounts: the rollback check of the cutover's
 * decision 2. A revert to PostgreSQL is safe only while disagree and mongoOnly are both empty.
 * mongoOnly holds only what PostgreSQL cannot express and gives no different access: a MongoDB
 * manager whose PostgreSQL record is employee with the same status (Hunter T6b1 M3). Every other
 * difference is a disagreement, labelled with the store that reaches further. `readMongo` returns
 * MongoDB's membership in the application's terms.
 */
export async function contractHolds(
  accounts: SignedInAccount[],
  readMongo: (account: SignedInAccount) => Promise<AppMembership>,
): Promise<ContractReport> {
  const report: ContractReport = { agree: [], disagree: [], mongoOnly: [] };
  for (const account of accounts) {
    const postgres = postgresInAppTerms(await postgresMembership(account));
    const mongo = await readMongo(account);
    const { email } = account.user;
    if (
      (!postgres && !mongo) ||
      (postgres && mongo && postgres.role === mongo.role && postgres.status === mongo.status)
    ) {
      report.agree.push(email);
    } else if (
      postgres &&
      mongo?.role === "manager" &&
      postgres.role === "employee" &&
      postgres.status === mongo.status
    ) {
      report.mongoOnly.push(email);
    } else {
      const difference = reach(postgres) - reach(mongo);
      report.disagree.push({
        email,
        wider: difference > 0 ? "postgres" : difference < 0 ? "mongo" : "neither",
      });
    }
  }
  return report;
}

/** A browser presenting the account's one session to the application. */
export function sessionBrowserFor({ session }: SignedInAccount): Browser {
  const browser = new Browser();
  browser.writeSession(session as unknown as Record<string, unknown>);
  return browser;
}

export async function signIn(browser: Browser, user: TestUser, next?: string) {
  return browser.postForm("/auth/login", {
    email: user.email,
    password: user.password,
    ...(next === undefined ? {} : { next }),
  });
}

export async function signedInBrowser(user: TestUser): Promise<Browser> {
  const browser = new Browser();
  const response = await signIn(browser, user);
  expect(response.status).toBe(303);
  expect(browser.hasSession()).toBe(true);
  return browser;
}

/** A Supabase client with only the publishable key, as any visitor could create. */
export function publicClient(): SupabaseClient {
  return createClient(supabaseUrl, publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

/** Waits for the newest email sent to `address` in the local mail inbox and returns its HTML. */
export async function latestEmailHtml(address: string): Promise<string> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const search = await fetch(
      `${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}&limit=1`,
    );
    const { messages } = (await search.json()) as { messages: { ID: string }[] };
    if (messages.length > 0) {
      const message = await fetch(`${mailpitUrl}/api/v1/message/${messages[0].ID}`);
      return ((await message.json()) as { HTML: string }).HTML;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`No email arrived for ${address}.`);
}

/** Checks that no response body or server log line contains a credential. */
export function expectNoCredentialLeaks(): void {
  const serverLog = readFileSync(serverLogPath, "utf8");

  for (const text of [...observedBodies, serverLog]) {
    expect(text).not.toContain(secretKey);
    expect(text).not.toContain("sb_secret_");
    for (const password of testPasswords) expect(text).not.toContain(password);
  }
  // Access and refresh tokens must not be written to the server log.
  expect(serverLog).not.toMatch(/eyJ[\w-]+\.eyJ[\w-]+/);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
