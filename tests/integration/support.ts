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

import type { AgedSessionKind } from "./aged-sessions";
import { challengeToAal2, enrolTotp, type EnrolledFactor } from "./factor-trust";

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
// The shared root HR fixture's generated password is checked too, and so is its
// authenticator secret, like every other HR account's.
const testPasswords: string[] = [inject("fixtureHrPassword"), inject("fixtureHrTotpSecret")].filter(
  Boolean,
);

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
export async function createTestUser(
  role: MembershipRole | null,
  label = role ?? "none",
  { secondFactor = true }: { secondFactor?: boolean } = {},
) {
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
  const user = { userId, email, password } satisfies TestUser;
  // secondFactor: false only where a test needs an HR account with no second factor.
  if (role === "hr" && secondFactor) await enrolSecondFactor(user);
  return user;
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
 * is refused. `version` is the person's current record version, which the caller reads exactly;
 * a stale one fails with "conflict" rather than being guessed.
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
  // As the terminate action does: from a current status to terminated, and nothing else.
  await service.updatePerson(
    actingUser({ userId: root.authUserId }),
    person.personId,
    version,
    { employmentStatus: "terminated", leftOn },
    { statusChange: { from: ["active", "on_leave"], to: ["terminated"] } },
  );
}

export async function enableTestUser(user: Pick<TestUser, "email">): Promise<void> {
  await enableAccount(stores, user.email);
}

export function trackUser(userId: string, password?: string): void {
  createdUserIds.push(userId);
  if (password) testPasswords.push(password);
}

/** Every Auth account's email, for a file to check it leaves none of its own behind. */
export async function authAccountEmails(): Promise<string[]> {
  const emails: string[] = [];
  for (let page = 1; ; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(`Could not list the accounts: ${error.message}`);
    // An empty page ends the list, whatever page size the server keeps to.
    if (data.users.length === 0) return emails;
    emails.push(...data.users.map((user) => user.email ?? user.id));
  }
}

export async function deleteTestUsers(): Promise<void> {
  // Grants first, through the provisioner, so no account is deleted while it holds one. The
  // shared root HR fixture is never in this list.
  for (const email of grantedEmails.splice(0)) await revokePeopleManage(stores, email);
  for (const userId of createdUserIds.splice(0)) {
    await admin.auth.admin.deleteUser(userId);
  }
}

/** A membership as MongoDB holds it; null for none. */
export type AppMembership = { role: string; status: "active" | "disabled" } | null;

export type SeedOptions = {
  label: string;
  /** The MongoDB membership; peopleManage adds the people.manage grant. Null for none. */
  membership: (NonNullable<AppMembership> & { peopleManage?: boolean }) | null;
};

/**
 * An account with exactly the given MongoDB membership, written through the provisioner directly
 * rather than the command line, so a test can seed any state, including ones the command line
 * never leaves an account in (an active hr member without a grant, a disabled hr member).
 * Disabled memberships are not banned in Supabase, so the membership decision is what gets
 * tested. Grants are revoked by deleteTestUsers like every other fixture's.
 */
export async function seedAccount({ label, membership }: SeedOptions): Promise<TestUser> {
  const email = uniqueEmail(label);
  const { userId, password } = await createAccount(admin, email);
  createdUserIds.push(userId);
  testPasswords.push(password);

  if (membership) {
    await placePerson(email, label);
    const person = await stores.provisioner.findPerson({ workEmail: email });
    if (!person) throw new Error("The seeded person was not found.");
    await stores.provisioner.setMembership(userId, {
      personId: person.personId,
      role: membership.role as MembershipRole,
      status: membership.status,
    });
    if (membership.peopleManage) {
      await stores.provisioner.grant(userId);
      grantedEmails.push(email);
    }
  }
  return { userId, email, password };
}

/**
 * An active hr member, with or without people.manage: the one place tests make HR accounts in
 * MongoDB directly, so it enrols the trusted second factor that HR access needs.
 */
export async function seedHrAccount(label: string, peopleManage = false): Promise<TestUser> {
  const user = await seedAccount({
    label,
    membership: { role: "hr", status: "active", peopleManage },
  });
  await enrolSecondFactor(user);
  return user;
}

/*
 * Second factors. Every HR account the helpers make enrols a TOTP factor, and the
 * provisioner records it as trusted. The enrolment's sign-in ends at aal2 and is kept as the
 * account's first session, so enrolling adds no sign-in for an account that signs in once.
 */
const enrolledFactors = new Map<string, EnrolledFactor>();
const enrolmentSessions = new Map<string, SignedInAccount>();

/** Sets the factors the app trusts for an account, through the provisioner. Never the root HR. */
export function trustFactors(
  user: TestUser,
  factorIds: readonly string[],
  options?: { resetAt?: Date | null },
): Promise<{ version: number }> {
  assertNotSharedFixture(user);
  return stores.provisioner.trustFactors(user.userId, factorIds, options);
}

/** Enrols and verifies a TOTP factor for an hr account and trusts it. Never the root HR. */
export async function enrolSecondFactor(user: TestUser): Promise<void> {
  assertNotSharedFixture(user);
  const client = publicClient();
  const { data, error } = await client.auth.signInWithPassword({
    email: user.email,
    password: user.password,
  });
  if (error || !data.session) throw new Error(`Could not sign in to enrol: ${error?.message}`);
  const { factor, session } = await enrolTotp(client);
  testPasswords.push(factor.secret);
  await trustFactors(user, [factor.factorId]);
  enrolledFactors.set(user.userId, factor);
  enrolmentSessions.set(user.userId, { user, client, session });
}

/** The factor the helpers enrolled for an account, to compute its codes; never the root HR's. */
export function enrolledFactorOf(user: TestUser): EnrolledFactor {
  const factor = enrolledFactors.get(user.userId);
  if (!factor) throw new Error("The account has no enrolled factor.");
  return factor;
}

/** The ids of the factors the helpers enrolled for an account; none for a non-HR account. */
export function factorIdsOf(userId: string): string[] {
  const factor = enrolledFactors.get(userId);
  return factor ? [factor.factorId] : [];
}

/**
 * An account with one sign-in, made outside the application with the publishable key and reused
 * for every read and request, so a suite stays well under the Auth server's
 * sign-in limit. Refused accounts get a real session this way too.
 */
export type SignedInAccount = { user: TestUser; client: SupabaseClient; session: Session };

export async function signInOnce(user: TestUser): Promise<SignedInAccount> {
  // An HR account's first session is the one its enrolment ended with; later ones pass the
  // challenge, so every HR session the helpers hand out is aal2.
  const enrolment = enrolmentSessions.get(user.userId);
  if (enrolment) {
    enrolmentSessions.delete(user.userId);
    return enrolment;
  }
  const client = publicClient();
  const { data, error } = await client.auth.signInWithPassword({
    email: user.email,
    password: user.password,
  });
  if (error || !data.session) throw new Error(`Could not sign in: ${error?.message}`);
  const factor = enrolledFactors.get(user.userId);
  const session = factor ? await challengeToAal2(client, factor) : data.session;
  return { user, client, session };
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

/**
 * A browser with a session for the account. An HR account with a second factor gets its aal2
 * session from signInOnce, as the challenge page will give it; every other account signs in
 * through the login form. Tests of the form itself call signIn.
 */
export async function signedInBrowser(user: TestUser): Promise<Browser> {
  if (enrolledFactors.has(user.userId)) {
    const browser = sessionBrowserFor(await signInOnce(user));
    expect(browser.hasSession()).toBe(true);
    return browser;
  }
  const browser = new Browser();
  const response = await signIn(browser, user);
  expect(response.status).toBe(303);
  expect(browser.hasSession()).toBe(true);
  return browser;
}

/**
 * The aged session made for one stale-proof check at the start of the suite (aged-sessions.ts),
 * once its code is older than `limitSeconds` by five seconds: if the suite reached the check
 * sooner, this waits for the rest, so the check never runs with a code that is still fresh. Only
 * that check may use it. Its password and factor secret join the leak check; global setup removes
 * the account.
 */
export async function agedSession(
  kind: AgedSessionKind,
  limitSeconds: number,
): Promise<{ user: TestUser; browser: Browser; factor: EnrolledFactor }> {
  const aged = inject("agedSessions")[kind];
  testPasswords.push(aged.password, aged.totpSecret);
  const waitMs = aged.provedAt + (limitSeconds + 5) * 1000 - Date.now();
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  const browser = new Browser();
  browser.writeSession(aged.session as unknown as Record<string, unknown>);
  const factor = Object.defineProperty(
    { factorId: aged.factorId, lastStep: aged.lastStep },
    "secret",
    { value: aged.totpSecret, enumerable: false },
  ) as EnrolledFactor;
  return {
    user: { userId: aged.userId, email: aged.email, password: aged.password },
    browser,
    factor,
  };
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
