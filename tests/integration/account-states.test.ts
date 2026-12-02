import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

// The application's own MongoDB reader (Hunter T6b1 M2). This file alone among the integration
// tests may import it (eslint.config.mjs, import-boundary.test.ts). server-only refuses to load
// outside a server bundle, so it is stubbed for this test process.
import { createVerifiedSessionForTests } from "@/lib/auth/verified-session";
import { getPerson } from "@/lib/data/access/people";
import { getDatabase } from "@/lib/data/internal/client";
import { AccessDenied, isCapabilities, resolveCapabilities } from "@/lib/data/internal/policy";

import { aalOf } from "./factor-trust";
import {
  admin,
  Browser,
  createTestUser,
  deleteTestUsers,
  expectNoCredentialLeaks,
  factorIdsOf,
  seedAccount,
  seedHrAccount,
  sessionBrowserFor,
  signIn,
  signInOnce,
  stores,
  terminatePerson,
  type AppMembership,
  type SeedOptions,
  type SignedInAccount,
  type TestUser,
} from "./support";

vi.mock("server-only", () => ({}));

// The reader connects as the application does, through this test process's environment only; the
// application server is started with its own.
process.env.MONGODB_URL = inject("appMongoUrl");
process.env.MONGODB_DATABASE = inject("mongoDatabase");

/*
 * What the application answers for each account state, read from MongoDB, the only store of
 * memberships. Every expectation comes from the account's MongoDB record through the
 * application's own reader, and the login, the portals and both APIs must agree with it.
 */

const active = "active" as const;
const disabled = "disabled" as const;

const cases: SeedOptions[] = [
  { label: "employee", membership: { role: "employee", status: active } },
  { label: "manager", membership: { role: "manager", status: active } },
  { label: "hr", membership: { role: "hr", status: active } },
  { label: "hr-manages-people", membership: { role: "hr", status: active, peopleManage: true } },
  { label: "employee-disabled", membership: { role: "employee", status: disabled } },
  { label: "hr-disabled", membership: { role: "hr", status: disabled } },
  { label: "none", membership: null },
];

/** MongoDB's membership, read through the provisioner. */
async function storedMembership({ user }: SignedInAccount): Promise<AppMembership> {
  return stores.provisioner.findMembership(user.userId);
}

/**
 * The account's capabilities as the session resolves them: the application's reader over the
 * hr-app connection, from a verified session for the account. The one place these tests build a
 * session: an account with second factors gets an aal2 session that lists them, as Supabase
 * issues after the challenge (T10a1b).
 */
function capabilitiesOf(
  account: Pick<SignedInAccount, "user">,
  factorIds: readonly string[] = factorIdsOf(account.user.userId),
) {
  const now = Math.floor(Date.now() / 1000);
  const secondFactor = factorIds.length
    ? {
        aal: "aal2" as const,
        verifiedFactors: factorIds.map((id) => ({ id, type: "totp" })),
        amr: [
          { method: "totp", timestamp: now },
          { method: "password", timestamp: now },
        ],
      }
    : {};
  return resolveCapabilities(
    createVerifiedSessionForTests({ authUserId: account.user.userId, ...secondFactor }),
  );
}

/** Capabilities, or a failed test naming the second-factor state the reader gave instead. */
async function resolvedCapabilitiesOf(...args: Parameters<typeof capabilitiesOf>) {
  const resolved = await capabilitiesOf(...args);
  if (!isCapabilities(resolved)) {
    throw new Error(`Expected capabilities, got a pending second factor: ${resolved.state}.`);
  }
  return resolved;
}

/** What a membership decides: no access, disabled, or access with a role. */
type Decision = "no-membership" | "disabled" | { role: string; managesPeople?: boolean };

function decisionOf(membership: AppMembership): Decision {
  if (!membership) return "no-membership";
  return membership.status === "active" ? { role: membership.role } : "disabled";
}

/** The decision the application's own reader makes, which the session uses. */
async function applicationDecision(account: SignedInAccount): Promise<Decision> {
  try {
    const capabilities = await resolvedCapabilitiesOf(account);
    return { role: capabilities.role, managesPeople: capabilities.managesPeople };
  } catch (error) {
    if (!(error instanceof AccessDenied)) throw error;
    if (error.reason === "disabled") return "disabled";
    if (error.reason === "no-membership") return "no-membership";
    throw new Error(`Unexpected refusal for a seeded account: ${error.reason}.`);
  }
}

type Expected = {
  login: string;
  api: { status: number; body: unknown };
  adminInbox: number;
  chat: number;
  adminApi: { status: number; body: unknown };
};

/** What the application must answer for a decision. */
function expectedFor(decision: Decision): Expected {
  if (decision === "no-membership" || decision === "disabled") {
    return {
      login: `/login?error=${decision}`,
      api: { status: 403, body: { error: decision } },
      adminInbox: 307,
      chat: 307,
      adminApi: { status: 403, body: { error: decision } },
    };
  }
  const hr = decision.role === "hr";
  return {
    // A password sign-in never passes the second factor: an HR member keeps the aal1 session and
    // goes on to the challenge.
    login: hr ? "/auth/two-factor" : "/chat",
    api: { status: 200, body: { role: decision.role, status: active } },
    adminInbox: hr ? 200 : 307,
    chat: 200,
    adminApi: hr
      ? { status: 200, body: { role: "hr", managesPeople: decision.managesPeople } }
      : { status: 403, body: { error: "forbidden" } },
  };
}

const seeded: { state: SeedOptions; account: SignedInAccount }[] = [];

beforeAll(async () => {
  for (const state of cases) {
    const user =
      state.membership?.role === "hr" && state.membership.status === active
        ? await seedHrAccount(state.label, state.membership.peopleManage)
        : await seedAccount(state);
    seeded.push({ state, account: await signInOnce(user) });
  }
}, 180_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

// The tests run in this order: the login test comes last, because the application ends every
// session of an account it refuses, including the one the earlier tests reuse.
describe("each membership state, read from MongoDB", () => {
  it("holds what was seeded", async () => {
    for (const { state, account } of seeded) {
      expect(await storedMembership(account), state.label).toEqual(
        state.membership ? { role: state.membership.role, status: state.membership.status } : null,
      );
    }
  });

  it("is decided by the application's own reader as the record implies", async () => {
    // The reader uses the application's least-privileged user, not the provisioner.
    expect(getDatabase().client.options.credentials?.username).toBe("hr-app");
    for (const { state, account } of seeded) {
      const decision = await applicationDecision(account);
      expect(
        typeof decision === "string" ? decision : { role: decision.role },
        state.label,
      ).toEqual(decisionOf(await storedMembership(account)));
      if (typeof decision !== "string") {
        expect(decision.managesPeople, state.label).toBe(Boolean(state.membership?.peopleManage));
      }
    }
  });

  it("answers the session API, the portals and the HR API as decided", async () => {
    for (const { state, account } of seeded) {
      const expected = expectedFor(await applicationDecision(account));
      // The real cookie path: the account's own Auth session, verified by the application. HR
      // rows hold an aal2 token from the challenge (B's T10a1c note 5).
      if (state.membership?.role === "hr" && state.membership.status === active) {
        expect(aalOf(account.session), state.label).toBe("aal2");
      }
      const browser = sessionBrowserFor(account);

      const api = await browser.get("/api/session");
      expect(api.status, state.label).toBe(expected.api.status);
      expect(JSON.parse(api.body), state.label).toEqual(expected.api.body);

      const inbox = await browser.get("/admin/inbox");
      expect(inbox.status, state.label).toBe(expected.adminInbox);
      if (expected.adminInbox !== 200) {
        expect(inbox.location, state.label).toBe("/access-denied");
      }

      const chat = await browser.get("/chat");
      expect(chat.status, state.label).toBe(expected.chat);
      if (expected.chat !== 200) expect(chat.location, state.label).toBe("/access-denied");

      const adminApi = await browser.get("/api/admin/access");
      expect(adminApi.status, state.label).toBe(expected.adminApi.status);
      expect(JSON.parse(adminApi.body), state.label).toEqual(expected.adminApi.body);
    }
  });

  it("signs each account in, or refuses it, as decided", async () => {
    // Read first: each refused sign-in ends that account's sessions.
    const expectations = [];
    for (const { account } of seeded) {
      expectations.push(expectedFor(await applicationDecision(account)));
    }
    for (const [index, { state, account }] of seeded.entries()) {
      const expected = expectations[index];
      const browser = new Browser();
      const response = await signIn(browser, account.user);
      expect(response.status, state.label).toBe(303);
      expect(response.location, state.label).toBe(expected.login);
      expect(browser.hasSession(), state.label).toBe(expected.api.status === 200);
    }
  });
});

/**
 * The person's record version, read exactly through the application's own reader as the shared
 * root HR fixture, who may see every field of every person (Hunter T6b2b L4).
 */
async function personVersion(user: TestUser): Promise<number> {
  const root = await stores.provisioner.findPerson({ employeeNumber: inject("fixtureManager") });
  const person = await stores.provisioner.findPerson({ workEmail: user.email });
  if (!root?.authUserId || !person) throw new Error("personVersion needs a seeded person.");
  const hr = await resolvedCapabilitiesOf(
    { user: { userId: root.authUserId, email: "", password: "" } },
    [inject("fixtureHrFactorId")],
  );
  const view = await getPerson(hr, person.personId);
  if (typeof view?.version !== "number") throw new Error("The person's version could not be read.");
  return view.version;
}

/*
 * Account states the session must refuse or follow over HTTP (Hunter T6b1 L1, T6b2c M1). Each
 * account here has its own sign-in, separate from the set above.
 */
describe("account states over HTTP", () => {
  async function expectRefused(
    account: SignedInAccount,
    decision: "disabled" | "no-membership",
    loginError: string = decision,
  ) {
    const browser = sessionBrowserFor(account);
    for (const path of ["/chat", "/admin/inbox"]) {
      expect((await browser.get(path)).location, path).toBe("/access-denied");
    }
    for (const path of ["/api/session", "/api/admin/access"]) {
      const response = await browser.get(path);
      expect(response.status, path).toBe(403);
      expect(JSON.parse(response.body), path).toEqual({ error: decision });
    }
    const login = await signIn(new Browser(), account.user);
    expect(login.location).toBe(`/login?error=${loginError}`);
  }

  it("refuses a person who has left, though the membership is still active", async () => {
    const user = await seedAccount({
      label: "departed",
      membership: { role: "employee", status: active },
    });
    const account = await signInOnce(user);
    await terminatePerson(user, await personVersion(user));
    expect(await storedMembership(account)).toEqual({ role: "employee", status: active });
    // Refused as disabled, worded for a leaver (A6).
    const deniedPage = await sessionBrowserFor(account).get("/access-denied");
    expect(deniedPage.body).toContain("This account is no longer active.");
    await expectRefused(account, "disabled", "left");
  });

  it("applies a role change on the very next request, with no new sign-in", async () => {
    const user = await seedHrAccount("demoted");
    const browser = sessionBrowserFor(await signInOnce(user));
    expect((await browser.get("/api/admin/access")).status).toBe(200);

    await stores.provisioner.setMembership(user.userId, { role: "employee" });

    const api = await browser.get("/api/admin/access");
    expect(api.status).toBe(403);
    expect(JSON.parse(api.body)).toEqual({ error: "forbidden" });
    expect((await browser.get("/admin/inbox")).location).toBe("/access-denied");
    expect((await browser.get("/chat")).status).toBe(200);
  });

  it("refuses a banned account at sign-in and drops its existing session", async () => {
    const user = await seedAccount({
      label: "banned",
      membership: { role: "employee", status: active },
    });
    const browser = sessionBrowserFor(await signInOnce(user));
    expect((await browser.get("/chat")).status).toBe(200);

    const { error } = await admin.auth.admin.updateUserById(user.userId, {
      ban_duration: "876000h",
    });
    expect(error).toBeNull();

    const login = await signIn(new Browser(), user);
    expect(login.location).toBe("/login?error=disabled");
    // The Auth server rejects a banned user's session, so the old cookies count as signed out.
    expect((await browser.get("/chat")).location).toBe("/login");
    expect((await browser.get("/api/session")).status).toBe(401);
  });
});

/*
 * An HR member who signed in with a password only can reach no HR action: pages and routes get an
 * acting user only through actingUserFor, which a pending second factor cannot pass (a scan in
 * policy.test.ts), and the HR API refuses the session first (B's T10a1c note 1). The audit log,
 * read through the application's own reader, shows nothing done in their name.
 */
describe("an HR member at aal1 calling the HR API", () => {
  it("is refused and leaves no audit event", async () => {
    const user = await seedHrAccount("aal1-actor", true);
    const browser = new Browser();
    expect((await signIn(browser, user)).location).toBe("/auth/two-factor");

    const auditEvents = () => getDatabase().collection("auditEvents");
    const newest = () =>
      auditEvents()
        .find({}, { projection: { _id: 1 } })
        .sort({ _id: -1 })
        .limit(1)
        .toArray();
    const before = await newest();

    const read = await browser.get("/api/admin/access");
    expect(read.status).toBe(403);
    expect(JSON.parse(read.body)).toEqual({ error: "second-factor" });
    // The HR API has no write handler yet; a write to it is not allowed either.
    expect((await browser.postForm("/api/admin/access", { managesPeople: "true" })).status).toBe(
      405,
    );

    expect(await newest()).toEqual(before);
    expect(await auditEvents().countDocuments({ "actor.authUserId": user.userId })).toBe(0);
  });
});

/*
 * Every HR account the suite makes holds one verified TOTP factor that the registry trusts, and
 * its sessions are aal2 (T10a1b), as the rule now requires (T10a1c). The registry is read through
 * the application's own reader: it gives capabilities only for an aal2 session whose factors are
 * all trusted TOTP factors.
 */
describe("the second factor of HR fixtures", () => {
  async function expectOneVerifiedTotp(userId: string, factorId: string) {
    const { data, error } = await admin.auth.admin.mfa.listFactors({ userId });
    expect(error).toBeNull();
    expect(
      data?.factors.map(({ id, factor_type, status }) => ({ id, factor_type, status })),
    ).toEqual([{ id: factorId, factor_type: "totp", status: "verified" }]);
  }

  it.each([
    ["the command line", () => createTestUser("hr", "factor-cli")],
    ["the direct seed", () => seedHrAccount("factor-seeded")],
  ])("gives an HR account from %s a trusted factor and aal2 sessions", async (_source, make) => {
    const user = await make();
    const [factorId] = factorIdsOf(user.userId);
    await expectOneVerifiedTotp(user.userId, factorId);

    // The enrolment's session, then a fresh sign-in that passes the challenge.
    for (let session = 0; session < 2; session += 1) {
      const account = await signInOnce(user);
      expect(aalOf(account.session)).toBe("aal2");
    }
    expect(isCapabilities(await capabilitiesOf({ user }))).toBe(true);
    // The same account without its factor in the session gets none: the check has teeth.
    expect(await capabilitiesOf({ user }, [])).toEqual({
      authUserId: user.userId,
      state: "enrol",
      registryEntry: "none",
    });
  });

  it("gives the root HR a trusted factor", async () => {
    const root = await stores.provisioner.findPerson({ employeeNumber: inject("fixtureManager") });
    const factorId = inject("fixtureHrFactorId");
    await expectOneVerifiedTotp(root!.authUserId!, factorId);
    const user = { userId: root!.authUserId!, email: "", password: "" };
    expect(isCapabilities(await capabilitiesOf({ user }, [factorId]))).toBe(true);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
