import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import { actingUserFor } from "@/lib/data/access/acting-user";
import { getDatabase } from "@/lib/data/internal/client";
import {
  AccessDenied,
  DataUnavailable,
  audienceOf,
  isCapabilities,
  resolveCapabilities,
} from "@/lib/data/internal/policy";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { userNames } from "@/lib/data/internal/setup";

import { trustFactorsFor, type TestDatabase } from "../support";
import {
  accountId,
  addEnrolmentGrant,
  addMember,
  addOrg,
  addPerson,
  capsFor,
  factorIdFor,
  useAppDatabase,
  type Org,
  sessionFor,
} from "./fixtures";

let db: TestDatabase;
let root: Db;
let org: Org;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  org = await addOrg(root);
});

afterAll(async () => {
  await getDatabase().client.close();
  await db?.drop();
});

describe("the application connection", () => {
  it("runs as the least-privileged application user", async () => {
    const status = await getDatabase().command({ connectionStatus: 1 });
    expect(status.authInfo.authenticatedUsers).toEqual([{ user: userNames.app, db: db.name }]);
  });

  it("is created once per process for the same settings", () => {
    expect(getDatabase()).toBe(getDatabase());
  });

  it("is cached under a hash, never under the URL with its password", () => {
    getDatabase();
    const cache = (globalThis as { hrOperationsDataConnections?: Map<string, unknown> })
      .hrOperationsDataConnections;
    const keys = [...(cache?.keys() ?? [])];
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("resolveCapabilities", () => {
  it("reads an active employee's role and place fresh from the database", async () => {
    const { authUserId, person } = await addMember(root, org);
    const caps = await capsFor(sessionFor(authUserId));

    expect(caps).toMatchObject({
      authUserId,
      personId: String(person._id),
      role: "employee",
      permissions: [],
      isHr: false,
      managesPeople: false,
      departmentId: String(org.departmentId),
      locationId: String(org.locationId),
    });
    expect(Object.isFrozen(caps)).toBe(true);
    expect(audienceOf(caps)).toEqual({
      departmentId: String(org.departmentId),
      locationId: String(org.locationId),
    });
  });

  it("gives HR with people.manage the right to manage people, and HR without it not", async () => {
    const manager = await addMember(root, org, { role: "hr", permissions: ["people.manage"] });
    const plain = await addMember(root, org, { role: "hr", permissions: [] });

    expect(await resolveCapabilities(sessionFor(manager.authUserId))).toMatchObject({
      isHr: true,
      managesPeople: true,
      permissions: ["people.manage"],
    });
    expect(await resolveCapabilities(sessionFor(plain.authUserId))).toMatchObject({
      isHr: true,
      managesPeople: false,
    });
  });

  it("reads the grant from the permissions collection, where an empty list is no grant", async () => {
    const { authUserId } = await addMember(root, org, {
      role: "hr",
      permissions: ["people.manage"],
    });
    expect(
      await root.collection(collections.memberships).findOne({ _id: authUserId as never }),
    ).not.toHaveProperty("permissions");
    expect((await capsFor(sessionFor(authUserId))).managesPeople).toBe(true);

    // Revoked as the command line does it: the list is emptied, the document stays.
    await root
      .collection<{ _id: string } & Document>(collections.permissions)
      .updateOne({ _id: authUserId }, { $set: { grants: [] } });
    expect(await resolveCapabilities(sessionFor(authUserId))).toMatchObject({
      managesPeople: false,
      permissions: [],
    });
  });

  it("applies a role change on the next resolution", async () => {
    const { authUserId } = await addMember(root, org, {
      role: "hr",
      permissions: ["people.manage"],
    });
    expect((await capsFor(sessionFor(authUserId))).managesPeople).toBe(true);

    await root
      .collection<{ _id: string } & Document>(collections.memberships)
      .updateOne({ _id: authUserId }, { $set: { role: "employee", permissions: [] } });
    expect(await resolveCapabilities(sessionFor(authUserId))).toMatchObject({
      role: "employee",
      managesPeople: false,
    });
  });

  it("lists a manager's direct reports, leaving out leavers and other teams", async () => {
    const manager = await addMember(root, org, { role: "manager" });
    const report = await addPerson(root, org, { managerId: manager.person._id });
    await addPerson(root, org, {
      managerId: manager.person._id,
      employmentStatus: "terminated",
      leftOn: new Date("2026-06-30"),
    });
    await addPerson(root, org);

    const caps = await capsFor(sessionFor(manager.authUserId));
    expect(await caps.directReportIds()).toEqual([String(report._id)]);
  });

  it.each([
    ["no membership", async () => (await addPerson(root, org)) && accountId(), "no-membership"],
    [
      "a disabled membership",
      async () => (await addMember(root, org, { status: "disabled" })).authUserId,
      "disabled",
    ],
    [
      "a membership whose person record is missing",
      async () => {
        const { authUserId, person } = await addMember(root, org);
        await root.collection(collections.people).deleteOne({ _id: person._id });
        return authUserId;
      },
      "no-person",
    ],
    [
      "a person who has left",
      async () =>
        (
          await addMember(
            root,
            org,
            {},
            { employmentStatus: "terminated", leftOn: new Date("2026-06-30") },
          )
        ).authUserId,
      "left",
    ],
    [
      // No application path anonymises a person yet, so this is checked at the reader level.
      "an anonymised person",
      async () => {
        const { authUserId, person } = await addMember(root, org);
        // The anonymised shape the validator requires: no name, work email or account link.
        await root.collection(collections.people).updateOne(
          { _id: person._id },
          {
            $set: {
              employmentStatus: "terminated",
              leftOn: new Date("2026-06-30"),
              anonymisedAt: new Date("2026-07-31"),
            },
            $unset: { name: "", workEmail: "", authUserId: "" },
          },
        );
        return authUserId;
      },
      "left",
    ],
  ] as const)("refuses %s", async (_case, setUp, reason) => {
    const authUserId = await setUp();
    const refusal = resolveCapabilities(sessionFor(authUserId));
    await expect(refusal).rejects.toBeInstanceOf(AccessDenied);
    await expect(refusal).rejects.toMatchObject({ reason });
  });

  it("builds the people service's acting user from the resolved account only", async () => {
    const { authUserId } = await addMember(root, org, {
      role: "hr",
      permissions: ["people.manage"],
    });
    const user = actingUserFor(await capsFor(sessionFor(authUserId)));
    expect(user).toEqual({ authUserId });
  });
});

describe("an HR member's second factor", () => {
  /** An HR member whose one TOTP factor (factorIdFor) the provisioner trusts. */
  const trustedHr = () => addMember(root, org, { role: "hr", permissions: ["people.manage"] });
  const totp = (authUserId: string) => ({ id: factorIdFor(authUserId), type: "totp" });

  it("gives capabilities at aal2 with every verified factor a trusted TOTP factor", async () => {
    const { authUserId } = await trustedHr();
    const caps = await resolveCapabilities(sessionFor(authUserId));
    expect(isCapabilities(caps)).toBe(true);
    expect(caps).toMatchObject({ role: "hr", managesPeople: true });
    expect(caps).not.toHaveProperty("secondFactor");
  });

  it.each([
    [
      "challenge",
      "trusted",
      "an aal1 session with the trusted factor",
      (id: string) => sessionFor(id, { aal: "aal1" }),
    ],
    [
      "enrol",
      "reset",
      "no verified factor",
      (id: string) => sessionFor(id, { verifiedFactors: [] }),
    ],
    [
      "reset-needed",
      "reset",
      "a verified factor the registry does not trust",
      (id: string) =>
        sessionFor(id, {
          verifiedFactors: [{ id: "f0000000-0000-4000-8000-0000000000ff", type: "totp" }],
        }),
    ],
    [
      "reset-needed",
      "trusted",
      "a phone factor beside the trusted TOTP factor",
      (id: string) =>
        sessionFor(id, {
          verifiedFactors: [
            totp(id),
            { id: "f0000000-0000-4000-8000-0000000000fe", type: "phone" },
          ],
        }),
    ],
  ] as const)(
    "is pending (%s, registry %s) with %s",
    async (state, registryEntry, _case, session) => {
      const { authUserId } = await trustedHr();
      const pending = await resolveCapabilities(session(authUserId));
      expect(pending).toEqual({ authUserId, state, registryEntry, awaitingConfirmation: false });
      expect(Object.isFrozen(pending)).toBe(true);
      expect(isCapabilities(pending)).toBe(false);
      expect(() => actingUserFor(pending as never)).toThrow(TypeError);
      expect(() => audienceOf(pending as never)).toThrow(TypeError);
    },
  );

  it("reads never enrolled only for an HR member the provisioner made, with a provision grant", async () => {
    const { authUserId } = await addMember(root, org, { role: "hr" }, {}, { trusted: false });
    await addEnrolmentGrant(root, authUserId, "provision");
    // A later bootstrap grant does not take the first password away from an invited member.
    await addEnrolmentGrant(root, authUserId, "bootstrap");
    const pending = await resolveCapabilities(sessionFor(authUserId, { verifiedFactors: [] }));
    expect(pending).toEqual({
      authUserId,
      state: "enrol",
      registryEntry: "none",
      awaitingConfirmation: false,
    });
    expect(await resolveCapabilities(sessionFor(authUserId))).toEqual({
      authUserId,
      state: "reset-needed",
      registryEntry: "none",
      awaitingConfirmation: false,
    });
  });

  it.each([
    ["no grant (an account made before grants existed)", [] as const],
    ["only a bootstrap grant", ["bootstrap"] as const],
    ["only a reset grant", ["reset"] as const],
  ])("reads reset for an HR member with no registry entry and %s", async (_case, reasons) => {
    const { authUserId } = await addMember(root, org, { role: "hr" }, {}, { trusted: false });
    for (const reason of reasons) await addEnrolmentGrant(root, authUserId, reason);
    expect(await resolveCapabilities(sessionFor(authUserId, { verifiedFactors: [] }))).toEqual({
      authUserId,
      state: "enrol",
      registryEntry: "reset",
      awaitingConfirmation: false,
    });
  });

  it("reads reset after a reset, even with a provision grant", async () => {
    const { authUserId } = await addMember(root, org, { role: "hr" }, {}, { trusted: false });
    await addEnrolmentGrant(root, authUserId, "provision");
    const resetAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    await trustFactorsFor(root, authUserId, [], { resetAt });
    const session = sessionFor(authUserId, {
      verifiedFactors: [],
      issuedAt: Math.floor(Date.now() / 1000),
    });
    expect(await resolveCapabilities(session)).toEqual({
      authUserId,
      state: "enrol",
      registryEntry: "reset",
      awaitingConfirmation: false,
    });
  });

  it("needs a token issued more than five seconds after the last reset", async () => {
    const { authUserId } = await trustedHr();
    const resetAt = new Date(Math.floor(Date.now() / 1000) * 1000);
    await trustFactorsFor(root, authUserId, [factorIdFor(authUserId)], { resetAt });
    const issuedAt = (seconds: number) =>
      sessionFor(authUserId, { issuedAt: resetAt.getTime() / 1000 + seconds });

    const stale = {
      authUserId,
      state: "reset-needed",
      registryEntry: "trusted",
      awaitingConfirmation: false,
    };
    expect(await resolveCapabilities(issuedAt(-60))).toEqual(stale);
    expect(await resolveCapabilities(issuedAt(5))).toEqual(stale);
    expect(isCapabilities(await resolveCapabilities(issuedAt(6)))).toBe(true);
    // After the reset, with no trusted factor in the session: the registry shows the reset.
    expect(
      await resolveCapabilities(
        sessionFor(authUserId, { issuedAt: resetAt.getTime() / 1000 + 6, verifiedFactors: [] }),
      ),
    ).toEqual({ authUserId, state: "enrol", registryEntry: "reset", awaitingConfirmation: false });
  });

  it("carries a reset's password expiry only while enrolling again and until it is used", async () => {
    const { authUserId } = await trustedHr();
    const resetAt = new Date(Math.floor(Date.now() / 1000) * 1000);
    const expiresAt = new Date(resetAt.getTime() + 24 * 3_600_000);
    await trustFactorsFor(root, authUserId, [], { resetAt });
    await root
      .collection(collections.factorTrust)
      .updateOne({ _id: authUserId as never }, { $set: { passwordExpiresAt: expiresAt } });
    const after = (verifiedFactors?: []) =>
      resolveCapabilities(
        sessionFor(authUserId, {
          issuedAt: resetAt.getTime() / 1000 + 6,
          ...(verifiedFactors ? { verifiedFactors } : {}),
        }),
      );
    expect(await after([])).toEqual({
      authUserId,
      state: "enrol",
      registryEntry: "reset",
      awaitingConfirmation: false,
      passwordExpiry: { expiresAt },
    });
    // With a factor the session is not enrolling: no allowance, whatever the entry holds.
    expect(await after()).not.toHaveProperty("passwordExpiry");

    // A use recorded for another deadline leaves this one; a use of this one spends it.
    const uses = root.collection<{ _id: string } & Document>(collections.passwordExpiryUses);
    await uses.insertOne({ _id: `${authUserId}:${expiresAt.getTime() - 1}`, usedAt: new Date() });
    expect(await after([])).toHaveProperty("passwordExpiry", { expiresAt });
    await uses.insertOne({ _id: `${authUserId}:${expiresAt.getTime()}`, usedAt: new Date() });
    expect(await after([])).toEqual({
      authUserId,
      state: "enrol",
      registryEntry: "reset",
      awaitingConfirmation: false,
    });

    // No expiry recorded: nothing is allowed.
    await root
      .collection(collections.factorTrust)
      .updateOne({ _id: authUserId as never }, { $unset: { passwordExpiresAt: "" } });
    expect(await after([])).not.toHaveProperty("passwordExpiry");
  });

  it("takes a change to the registry on the next resolution", async () => {
    const { authUserId } = await trustedHr();
    expect(isCapabilities(await resolveCapabilities(sessionFor(authUserId)))).toBe(true);
    await trustFactorsFor(root, authUserId, ["f0000000-0000-4000-8000-0000000000fd"]);
    // No reset and no provision grant: the fixture's account was not made by the provisioner.
    expect(await resolveCapabilities(sessionFor(authUserId))).toEqual({
      authUserId,
      state: "reset-needed",
      registryEntry: "reset",
      awaitingConfirmation: false,
    });
  });

  it.each([
    ["disabled", { status: "disabled" }, {}],
    ["left", {}, { employmentStatus: "terminated", leftOn: new Date("2026-06-30") }],
  ] as const)(
    "never hides a %s HR member's refusal behind the second factor",
    async (reason, membership, person) => {
      // No factor and no registry entry: the membership and person checks still come first.
      const { authUserId } = await addMember(root, org, { role: "hr", ...membership }, person, {
        trusted: false,
      });
      const refusal = resolveCapabilities(
        sessionFor(authUserId, { aal: "aal1", verifiedFactors: [] }),
      );
      await expect(refusal).rejects.toBeInstanceOf(AccessDenied);
      await expect(refusal).rejects.toMatchObject({ reason });
    },
  );

  it("is not asked of employees and managers, whatever their session", async () => {
    for (const role of ["employee", "manager"]) {
      const { authUserId } = await addMember(root, org, { role });
      const plain = sessionFor(authUserId, { aal: "aal1", verifiedFactors: [] });
      expect(isCapabilities(await resolveCapabilities(plain))).toBe(true);
    }
  });
});

describe("when the database cannot be read", () => {
  it("refuses instead of allowing", async () => {
    const { authUserId } = await addMember(root, org);
    const saved = { url: process.env.MONGODB_URL, database: process.env.MONGODB_DATABASE };
    // Settings for a server that is not running: the read fails, and access must be refused.
    process.env.MONGODB_URL =
      "mongodb://127.0.0.1:1/?directConnection=true&serverSelectionTimeoutMS=500";
    try {
      await expect(resolveCapabilities(sessionFor(authUserId))).rejects.toBeInstanceOf(
        DataUnavailable,
      );
    } finally {
      await getDatabase().client.close();
      process.env.MONGODB_URL = saved.url;
      process.env.MONGODB_DATABASE = saved.database;
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
