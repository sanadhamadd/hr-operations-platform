import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

// The application's own MongoDB reader (Hunter T6b1 M2). This file alone among the integration
// tests may import it (eslint.config.mjs, import-boundary.test.ts). server-only refuses to load
// outside a server bundle, so it is stubbed for this test process.
import { createVerifiedSessionForTests } from "@/lib/auth/verified-session";
import { getDatabase } from "@/lib/data/internal/client";
import { getPerson } from "@/lib/data/access/people";
import { AccessDenied, resolveCapabilities } from "@/lib/data/internal/policy";

import {
  Browser,
  contractHolds,
  deleteTestUsers,
  expectNoCredentialLeaks,
  postgresInAppTerms,
  postgresMembership,
  seedBoth,
  sessionBrowserFor,
  signIn,
  signInOnce,
  stores,
  type AppMembership,
  type ContractReport,
  type SeedOptions,
  type SignedInAccount,
  type TestUser,
  admin,
  terminatePerson,
} from "./support";

vi.mock("server-only", () => ({}));

// The reader connects as the application does, through this test process's environment only; the
// application server is started with its own.
process.env.MONGODB_URL = inject("appMongoUrl");
process.env.MONGODB_DATABASE = inject("mongoDatabase");

/*
 * The membership contract between the two stores, which gates moving the session from PostgreSQL to
 * MongoDB. Accounts where the stores agree must keep their access across the move. Accounts where
 * they disagree show which store the session reads: every HTTP expectation is computed from the
 * store named by sessionStore, so these cases fail until the session really reads that store
 * (Hunter T6b1 M1). The cutover set sessionStore to "mongo": the disagreement accounts now follow
 * MongoDB, and an account only PostgreSQL holds is refused.
 */
const sessionStore: "postgres" | "mongo" = "mongo";

type Classification = "agree" | "mongoOnly" | { wider: "postgres" | "mongo" | "neither" };
type ContractCase = SeedOptions & { expected: Classification };

const active = "active" as const;
const disabled = "disabled" as const;

const cases: ContractCase[] = [
  // Both stores agree.
  {
    label: "agree-employee",
    postgres: { role: "employee", status: active },
    mongo: { role: "employee", status: active },
    expected: "agree",
  },
  {
    label: "agree-hr",
    postgres: { role: "hr_admin", status: active },
    mongo: { role: "hr", status: active },
    expected: "agree",
  },
  {
    label: "agree-hr-manages-people",
    postgres: { role: "hr_admin", status: active },
    mongo: { role: "hr", status: active, peopleManage: true },
    expected: "agree",
  },
  {
    label: "agree-employee-disabled",
    postgres: { role: "employee", status: disabled },
    mongo: { role: "employee", status: disabled },
    expected: "agree",
  },
  {
    label: "agree-hr-disabled",
    postgres: { role: "hr_admin", status: disabled },
    mongo: { role: "hr", status: disabled },
    expected: "agree",
  },
  { label: "agree-none", postgres: null, mongo: null, expected: "agree" },

  // PostgreSQL reaches further than MongoDB: access the cutover takes away.
  {
    label: "pg-wider-hr-vs-disabled",
    postgres: { role: "hr_admin", status: active },
    mongo: { role: "hr", status: disabled },
    expected: { wider: "postgres" },
  },
  {
    label: "pg-wider-hr-vs-employee",
    postgres: { role: "hr_admin", status: active },
    mongo: { role: "employee", status: active },
    expected: { wider: "postgres" },
  },
  {
    label: "pg-wider-hr-vs-manager",
    postgres: { role: "hr_admin", status: active },
    mongo: { role: "manager", status: active },
    expected: { wider: "postgres" },
  },
  {
    label: "pg-only-hr",
    postgres: { role: "hr_admin", status: active },
    mongo: null,
    expected: { wider: "postgres" },
  },
  {
    label: "pg-only-employee",
    postgres: { role: "employee", status: active },
    mongo: null,
    expected: { wider: "postgres" },
  },

  // MongoDB reaches further than PostgreSQL: access the cutover grants.
  {
    label: "mongo-wider-disabled-vs-hr",
    postgres: { role: "employee", status: disabled },
    mongo: { role: "hr", status: active },
    expected: { wider: "mongo" },
  },
  {
    label: "mongo-only-hr",
    postgres: null,
    mongo: { role: "hr", status: active },
    expected: { wider: "mongo" },
  },
  {
    label: "mongo-only-manager",
    postgres: null,
    mongo: { role: "manager", status: active },
    expected: { wider: "mongo" },
  },

  // What PostgreSQL cannot express and that gives no different access.
  {
    label: "manager-as-employee",
    postgres: { role: "employee", status: active },
    mongo: { role: "manager", status: active },
    expected: "mongoOnly",
  },
];

/** MongoDB's membership in the application's terms. */
async function mongoMembership({ user }: SignedInAccount): Promise<AppMembership> {
  return stores.provisioner.findMembership(user.userId);
}

/** What a membership decides: no access, disabled, or access with a role. */
/** managesPeople is known only from the application's reader, which reads the grant. */
type Decision = "no-membership" | "disabled" | { role: string; managesPeople?: boolean };

function decisionOf(membership: AppMembership): Decision {
  if (!membership) return "no-membership";
  return membership.status === "active" ? { role: membership.role } : "disabled";
}

/**
 * The decision the application's own MongoDB reader makes: resolveCapabilities over the hr-app
 * connection, which reads the membership, the person and the grant as the session will.
 */
async function applicationDecision({ user }: SignedInAccount): Promise<Decision> {
  try {
    const capabilities = await resolveCapabilities(
      createVerifiedSessionForTests({ authUserId: user.userId }),
    );
    return { role: capabilities.role, managesPeople: capabilities.managesPeople };
  } catch (error) {
    if (!(error instanceof AccessDenied)) throw error;
    if (error.reason === "disabled") return "disabled";
    if (error.reason === "no-membership") return "no-membership";
    throw new Error(`Unexpected refusal for a contract account: ${error.reason}.`);
  }
}

/** The decision the session makes, from the store sessionStore names. */
async function sessionDecision(account: SignedInAccount): Promise<Decision> {
  return sessionStore === "postgres"
    ? decisionOf(postgresInAppTerms(await postgresMembership(account)))
    : applicationDecision(account);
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
    login: hr ? "/admin/inbox" : "/chat",
    api: { status: 200, body: { role: decision.role, status: active } },
    adminInbox: hr ? 200 : 307,
    chat: 200,
    adminApi: hr
      ? { status: 200, body: { role: "hr", managesPeople: decision.managesPeople } }
      : { status: 403, body: { error: "forbidden" } },
  };
}

const seeded: { contract: ContractCase; account: SignedInAccount }[] = [];

beforeAll(async () => {
  for (const contract of cases) {
    seeded.push({ contract, account: await signInOnce(await seedBoth(contract)) });
  }
}, 180_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

// The tests run in this order: the login test comes last, because the application ends every
// session of an account it refuses, including the one the earlier tests reuse.
describe("the membership contract between PostgreSQL and MongoDB", () => {
  it("holds in each store what was seeded there", async () => {
    for (const { contract, account } of seeded) {
      expect(await postgresMembership(account), contract.label).toEqual(contract.postgres);
      expect(await mongoMembership(account), contract.label).toEqual(
        contract.mongo ? { role: contract.mongo.role, status: contract.mongo.status } : null,
      );
    }
  });

  it("decides through the application's own MongoDB reader as MongoDB's record implies", async () => {
    // The reader uses the application's least-privileged user, not the provisioner.
    expect(getDatabase().client.options.credentials?.username).toBe("hr-app");
    for (const { contract, account } of seeded) {
      const decision = await applicationDecision(account);
      expect(
        typeof decision === "string" ? decision : { role: decision.role },
        contract.label,
      ).toEqual(decisionOf(await mongoMembership(account)));
      if (typeof decision !== "string") {
        expect(decision.managesPeople, contract.label).toBe(Boolean(contract.mongo?.peopleManage));
      }
    }
  });

  it("classifies every account: agreement, disagreement by the wider store, or MongoDB-only", async () => {
    const expected: ContractReport = { agree: [], disagree: [], mongoOnly: [] };
    for (const { contract, account } of seeded) {
      const { email } = account.user;
      if (contract.expected === "agree") expected.agree.push(email);
      else if (contract.expected === "mongoOnly") expected.mongoOnly.push(email);
      else expected.disagree.push({ email, wider: contract.expected.wider });
    }
    expect(
      await contractHolds(
        seeded.map(({ account }) => account),
        mongoMembership,
      ),
    ).toEqual(expected);
  });

  it(`answers the session API, the portals and the HR API from ${sessionStore}`, async () => {
    for (const { contract, account } of seeded) {
      const expected = expectedFor(await sessionDecision(account));
      const browser = sessionBrowserFor(account);

      const api = await browser.get("/api/session");
      expect(api.status, contract.label).toBe(expected.api.status);
      expect(JSON.parse(api.body), contract.label).toEqual(expected.api.body);

      const inbox = await browser.get("/admin/inbox");
      expect(inbox.status, contract.label).toBe(expected.adminInbox);
      if (expected.adminInbox !== 200) {
        expect(inbox.location, contract.label).toBe("/access-denied");
      }

      // The widened sweep (Engineer A's note 2): the employee portal and the HR API as well.
      const chat = await browser.get("/chat");
      expect(chat.status, contract.label).toBe(expected.chat);
      if (expected.chat !== 200) expect(chat.location, contract.label).toBe("/access-denied");

      const adminApi = await browser.get("/api/admin/access");
      expect(adminApi.status, contract.label).toBe(expected.adminApi.status);
      expect(JSON.parse(adminApi.body), contract.label).toEqual(expected.adminApi.body);
    }
  });

  it(`signs each account in, or refuses it, from ${sessionStore}`, async () => {
    // Read first: each refused sign-in ends that account's sessions.
    const expectations = [];
    for (const { account } of seeded) {
      expectations.push(expectedFor(await sessionDecision(account)));
    }
    for (const [index, { contract, account }] of seeded.entries()) {
      const expected = expectations[index];
      const browser = new Browser();
      const response = await signIn(browser, account.user);
      expect(response.status, contract.label).toBe(303);
      expect(response.location, contract.label).toBe(expected.login);
      expect(browser.hasSession(), contract.label).toBe(expected.api.status === 200);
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
  const hr = await resolveCapabilities(
    createVerifiedSessionForTests({ authUserId: root.authUserId }),
  );
  const view = await getPerson(hr, person.personId);
  if (typeof view?.version !== "number") throw new Error("The person's version could not be read.");
  return view.version;
}

/*
 * Account states the session must refuse or follow over HTTP now that it reads MongoDB (Hunter
 * T6b1 L1, T6b2c M1). Each account here has its own sign-in, separate from the contract set above.
 */
describe("account states over HTTP, with the session on MongoDB", () => {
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

  it("refuses a person who has left, while PostgreSQL still holds an active membership", async () => {
    const user = await seedBoth({
      label: "departed",
      postgres: { role: "employee", status: active },
      mongo: { role: "employee", status: active },
    });
    const account = await signInOnce(user);
    await terminatePerson(user, await personVersion(user));
    // PostgreSQL gives the opposite answer: the session no longer reads it.
    expect(await postgresMembership(account)).toEqual({ role: "employee", status: active });
    // Refused as disabled, worded for a leaver (A6).
    const deniedPage = await sessionBrowserFor(account).get("/access-denied");
    expect(deniedPage.body).toContain("This account is no longer active.");
    await expectRefused(account, "disabled", "left");
  });

  it("applies a role change on the very next request, with no new sign-in", async () => {
    const user = await seedBoth({
      label: "demoted",
      postgres: { role: "hr_admin", status: active },
      mongo: { role: "hr", status: active },
    });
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
    const user = await seedBoth({
      label: "banned",
      postgres: { role: "employee", status: active },
      mongo: { role: "employee", status: active },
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

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
