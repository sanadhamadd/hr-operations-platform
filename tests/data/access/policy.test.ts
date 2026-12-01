import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createVerifiedSessionForTests } from "@/lib/auth/verified-session";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import { actingUserFor } from "@/lib/data/access/acting-user";
import { getDatabase } from "@/lib/data/internal/client";
import {
  AccessDenied,
  DataUnavailable,
  audienceOf,
  resolveCapabilities,
} from "@/lib/data/internal/policy";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { userNames } from "@/lib/data/internal/setup";

import { writeFactorTrust, type TestDatabase } from "../support";
import {
  accountId,
  addMember,
  addOrg,
  addPerson,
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
    const caps = await resolveCapabilities(sessionFor(authUserId));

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

  it("carries an HR member's two-factor standing from the trust registry, and ok for others", async () => {
    const hr = await addMember(root, org, { role: "hr", permissions: [] });
    const employee = await addMember(root, org);
    const totp = { id: "00000000-0000-4000-8000-00000000f001", type: "totp" };
    const at = (aal: "aal1" | "aal2") =>
      createVerifiedSessionForTests({ authUserId: hr.authUserId, aal, verifiedFactors: [totp] });

    // No registry entry: the factor is untrusted.
    expect((await resolveCapabilities(at("aal2"))).secondFactor).toBe("reset-needed");

    await writeFactorTrust(root, hr.authUserId, { trustedFactorIds: [totp.id] });
    expect((await resolveCapabilities(at("aal2"))).secondFactor).toBe("ok");
    expect((await resolveCapabilities(at("aal1"))).secondFactor).toBe("challenge");

    // A reset after the token was issued puts it back to reset-needed.
    await writeFactorTrust(root, hr.authUserId, {
      trustedFactorIds: [totp.id],
      resetAt: new Date(Date.now() + 60_000),
    });
    expect((await resolveCapabilities(at("aal2"))).secondFactor).toBe("reset-needed");

    const plain = createVerifiedSessionForTests({ authUserId: employee.authUserId });
    expect((await resolveCapabilities(plain)).secondFactor).toBe("ok");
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
    expect((await resolveCapabilities(sessionFor(authUserId))).managesPeople).toBe(true);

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
    expect((await resolveCapabilities(sessionFor(authUserId))).managesPeople).toBe(true);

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

    const caps = await resolveCapabilities(sessionFor(manager.authUserId));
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
    const user = actingUserFor(await resolveCapabilities(sessionFor(authUserId)));
    expect(user).toEqual({ authUserId });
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
