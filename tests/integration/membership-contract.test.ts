import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  Browser,
  contractHolds,
  deleteTestUsers,
  expectNoCredentialLeaks,
  postgresMembership,
  seedBoth,
  sessionBrowserFor,
  signIn,
  stores,
  type SeedOptions,
  type StoredMembership,
  type TestUser,
} from "./support";

/*
 * The membership contract between the two stores, which gates moving the session from PostgreSQL to
 * MongoDB. For every account below both stores agree, and the application answers as the
 * PostgreSQL record implies. Before the cutover the application reads PostgreSQL, so the answers
 * agree trivially; after it, the same assertions show that reading MongoDB changes nothing for these
 * accounts. PostgreSQL's hr_admin is the application's hr; that mapping lives in this suite's
 * helpers alone.
 */

/** Accounts both stores can express, written to each in its own terms. */
const agreementSet: SeedOptions[] = [
  {
    label: "contract-employee",
    postgres: { role: "employee", status: "active" },
    mongo: { role: "employee", status: "active" },
  },
  {
    label: "contract-hr",
    postgres: { role: "hr_admin", status: "active" },
    mongo: { role: "hr", status: "active" },
  },
  {
    label: "contract-hr-manages-people",
    postgres: { role: "hr_admin", status: "active" },
    mongo: { role: "hr", status: "active", peopleManage: true },
  },
  {
    label: "contract-employee-disabled",
    postgres: { role: "employee", status: "disabled" },
    mongo: { role: "employee", status: "disabled" },
  },
  {
    label: "contract-hr-disabled",
    postgres: { role: "hr_admin", status: "disabled" },
    mongo: { role: "hr", status: "disabled" },
  },
  { label: "contract-none", postgres: null, mongo: null },
];

/**
 * Outside the agreement set: MongoDB holds something PostgreSQL cannot express. Only the records
 * are checked here; what the application does with them changes at the cutover, and the cutover
 * adds those assertions.
 */
const managerOnly: SeedOptions = {
  label: "contract-manager",
  postgres: null,
  mongo: { role: "manager", status: "active" },
};

type Expected = { login: string; api: { status: number; body: unknown }; adminInbox: number };

/** What the application must answer, derived from the PostgreSQL record alone. */
function expectedFor(postgres: StoredMembership): Expected {
  if (!postgres) {
    return {
      login: "/login?error=no-membership",
      api: { status: 403, body: { error: "no-membership" } },
      adminInbox: 307,
    };
  }
  const role = postgres.role === "hr_admin" ? "hr" : postgres.role;
  if (postgres.status !== "active") {
    return {
      login: "/login?error=disabled",
      api: { status: 403, body: { error: "disabled" } },
      adminInbox: 307,
    };
  }
  return {
    login: role === "hr" ? "/admin/inbox" : "/chat",
    api: { status: 200, body: { role, status: "active" } },
    adminInbox: role === "hr" ? 200 : 307,
  };
}

const seeded: { options: SeedOptions; user: TestUser }[] = [];
let manager: TestUser;

beforeAll(async () => {
  for (const options of agreementSet) seeded.push({ options, user: await seedBoth(options) });
  manager = await seedBoth(managerOnly);
}, 120_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

describe("the membership contract between PostgreSQL and MongoDB", () => {
  it("has both stores agree for every account in the agreement set", async () => {
    for (const { options, user } of seeded) {
      expect(await postgresMembership(user), options.label).toEqual(options.postgres);
      const mongo = await stores.provisioner.findMembership(user.userId);
      expect(mongo, options.label).toEqual(
        options.mongo ? { role: options.mongo.role, status: options.mongo.status } : null,
      );
    }

    const report = await contractHolds(seeded.map(({ user }) => user));
    expect(report).toEqual({
      agree: seeded.map(({ user }) => user.email),
      disagree: [],
      mongoOnly: [],
    });
  });

  it("reports an account only MongoDB can express, so a revert would be unsafe", async () => {
    expect(await postgresMembership(manager)).toBeNull();
    expect(await stores.provisioner.findMembership(manager.userId)).toEqual({
      role: "manager",
      status: "active",
    });
    expect(await contractHolds([manager])).toEqual({
      agree: [],
      disagree: [],
      mongoOnly: [manager.email],
    });
  });

  it("signs each account in, or refuses it, as its PostgreSQL record implies", async () => {
    for (const { options, user } of seeded) {
      const expected = expectedFor(options.postgres);
      const browser = new Browser();
      const response = await signIn(browser, user);
      expect(response.status, options.label).toBe(303);
      expect(response.location, options.label).toBe(expected.login);
      expect(browser.hasSession(), options.label).toBe(expected.api.status === 200);
    }
  });

  it("answers the session API and the HR pages as the PostgreSQL record implies", async () => {
    for (const { options, user } of seeded) {
      const expected = expectedFor(options.postgres);
      // A real session made outside the application, so refused accounts present one too.
      const browser = await sessionBrowserFor(user);

      const api = await browser.get("/api/session");
      expect(api.status, options.label).toBe(expected.api.status);
      expect(JSON.parse(api.body), options.label).toEqual(expected.api.body);

      const inbox = await browser.get("/admin/inbox");
      expect(inbox.status, options.label).toBe(expected.adminInbox);
      if (expected.adminInbox !== 200) {
        expect(inbox.location, options.label).toBe("/access-denied");
      }
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
