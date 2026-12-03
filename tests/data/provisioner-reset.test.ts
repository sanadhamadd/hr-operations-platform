import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  createPeopleService,
  type PeopleService,
} from "@/lib/data/internal/privileged/people-service";
import { createProvisioner, type Provisioner } from "@/lib/data/internal/provisioner/provisioner";
import { seedOrganisation } from "@/lib/data/internal/seed/seed";

import { createTestDatabase, unauthorized, validationFailed, type TestDatabase } from "./support";

// The account operations module is server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

/*
 * The trust registry entry an authenticator reset writes, and the one people-service write that
 * uses up its password expiry: written in the reset's "requested" transaction, before anything is
 * removed; the expiry only with expirePassword, as a 24-hour deadline; removed once, by a
 * compare-and-set, by the people admin, who may do nothing else with the registry.
 */

let db: TestDatabase;
let root: Db;
let provisioner: Provisioner;
let peopleService: PeopleService;
let sequence = 0;
const uuid = () => `00000000-0000-4000-8000-${(++sequence).toString().padStart(12, "0")}`;
const requestId = () => `11111111-1111-4111-8111-${(++sequence).toString().padStart(12, "0")}`;
const day = 24 * 3_600_000;

beforeAll(async () => {
  db = await createTestDatabase(import.meta.url);
  root = await db.as("root");
  await seedOrganisation(inject("mongoRootUrl"), db.name, {});
  provisioner = createProvisioner({
    client: (await db.as("provisioner")).client,
    database: db.name,
  });
  peopleService = createPeopleService({
    client: (await db.as("peopleAdmin")).client,
    database: db.name,
    auth: {} as never,
  });
});

afterAll(async () => {
  await db?.drop();
});

const trustOf = (userId: string) =>
  root.collection<Document>(collections.factorTrust).findOne({ _id: userId as never });

async function member(role: "hr" | "manager" | "employee") {
  const holder = await root.collection(collections.people).findOne({
    authUserId: { $exists: false },
    managerId: { $ne: null },
  });
  const userId = uuid();
  await provisioner.setMembership(userId, { personId: String(holder!._id), role });
  return userId;
}

let operatorId: string | undefined;

/** Runs the "requested" step of a reset of `target`, as the command line does first. */
async function requestReset(target: string, expirePassword?: boolean) {
  operatorId ??= await member("hr");
  const operator = operatorId;
  const id = requestId();
  await provisioner.authenticatorReset(target, operator, {
    stage: "requested",
    requestId: id,
    factorIds: [],
    ...(expirePassword === undefined ? {} : { expirePassword }),
  });
  return id;
}

describe("an authenticator reset's request", () => {
  it("empties a trusted member's entry and records resetAt, with no password expiry", async () => {
    const target = await member("hr");
    const factor = uuid();
    await provisioner.trustFactors(target, [factor]);
    const before = Date.now();
    const id = await requestReset(target);
    const entry = await trustOf(target);
    expect(entry).toMatchObject({ trustedFactorIds: [], version: 2 });
    expect(entry).not.toHaveProperty("passwordExpiresAt");
    expect((entry!.resetAt as Date).getTime()).toBeGreaterThanOrEqual(before - 1_000);
    expect(entry!.updatedAt).toEqual(entry!.resetAt);

    // The request's own event records the entry's change, before and after.
    const [event] = await root
      .collection(collections.auditEvents)
      .find({ requestId: id })
      .toArray();
    expect(event).toMatchObject({
      action: "membership.authenticator_reset_requested",
      after: {
        expirePassword: false,
        factorTrust: {
          before: { version: 1, trustedFactorIds: [factor] },
          after: { version: 2, trustedFactorIds: [], resetAt: entry!.resetAt },
        },
      },
    });
  });

  it("creates the entry for a member who never had one", async () => {
    const target = await member("hr");
    expect(await trustOf(target)).toBeNull();
    await requestReset(target);
    expect(await trustOf(target)).toMatchObject({ trustedFactorIds: [], version: 1 });
  });

  it("records a password expiry 24 hours after resetAt only when asked", async () => {
    const target = await member("hr");
    await requestReset(target, true);
    const entry = await trustOf(target);
    expect((entry!.passwordExpiresAt as Date).getTime()).toBe(
      (entry!.resetAt as Date).getTime() + day,
    );

    // A later reset without the option removes it: an expiry never carries over.
    await requestReset(target, false);
    expect(await trustOf(target)).not.toHaveProperty("passwordExpiresAt");
  });

  it("writes nothing when the request is refused", async () => {
    const target = await member("manager");
    await expect(requestReset(target, true)).rejects.toMatchObject({ code: "not_authorized" });
    expect(await trustOf(target)).toBeNull();
  });

  it("refuses an expirePassword that is not true or false", async () => {
    const target = await member("hr");
    await expect(
      provisioner.authenticatorReset(target, (operatorId ??= await member("hr")), {
        stage: "requested",
        requestId: requestId(),
        factorIds: [],
        expirePassword: "yes" as never,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await trustOf(target)).toBeNull();
  });
});

describe("a promotion to hr", () => {
  it("starts the member with an empty entry, recorded on the membership's event", async () => {
    const userId = await member("manager");
    await provisioner.setMembership(userId, { role: "hr" });
    const entry = await trustOf(userId);
    expect(entry).toMatchObject({ trustedFactorIds: [], version: 1 });
    expect(entry!.resetAt).toBeInstanceOf(Date);
    const [event] = await root
      .collection(collections.auditEvents)
      .find({ action: "membership.update", "target.id": userId })
      .toArray();
    expect(event).toMatchObject({
      after: { role: "hr", factorTrust: { before: null, after: { trustedFactorIds: [] } } },
    });
  });

  it("empties an entry left from an earlier time as hr, and a role change within hr writes none", async () => {
    const userId = await member("hr");
    await provisioner.trustFactors(userId, [uuid()]);
    await provisioner.setMembership(userId, { role: "manager" });
    await provisioner.setMembership(userId, { role: "hr" });
    expect(await trustOf(userId)).toMatchObject({ trustedFactorIds: [], version: 2 });
    await provisioner.setMembership(userId, { status: "disabled" });
    await provisioner.setMembership(userId, { status: "active" });
    expect(await trustOf(userId)).toMatchObject({ version: 2 });
  });

  it("is the only way in: a member created as hr has no entry yet", async () => {
    expect(await trustOf(await member("hr"))).toBeNull();
  });
});

describe("the registry's validator after migration 8", () => {
  const entry = (change: Document) => ({
    _id: uuid(),
    trustedFactorIds: [],
    updatedAt: new Date(),
    version: 1,
    ...change,
  });

  it("takes a password expiry as a date", async () => {
    await expect(
      root
        .collection<{ _id: string } & Document>(collections.factorTrust)
        .insertOne(entry({ passwordExpiresAt: new Date() })),
    ).resolves.toMatchObject({ acknowledged: true });
  });

  it.each([
    ["a password expiry that is not a date", { passwordExpiresAt: "2026-12-04" }],
    ["a field it does not know", { passwordExpires: new Date() }],
  ])("refuses %s", async (_case, change) => {
    await expect(
      root.collection<{ _id: string } & Document>(collections.factorTrust).insertOne(entry(change)),
    ).rejects.toMatchObject(validationFailed);
  });
});

describe("using up a password expiry", () => {
  async function expired(): Promise<{
    userId: string;
    expected: { expiresAt: Date; version: number };
  }> {
    const userId = await member("hr");
    await requestReset(userId, true);
    const entry = await trustOf(userId);
    return {
      userId,
      expected: { expiresAt: entry!.passwordExpiresAt as Date, version: entry!.version as number },
    };
  }

  it("removes it once, moving the version on", async () => {
    const { userId, expected } = await expired();
    expect(await peopleService.clearPasswordExpiry(userId, expected)).toBe(true);
    expect(await trustOf(userId)).not.toHaveProperty("passwordExpiresAt");
    expect(await trustOf(userId)).toMatchObject({
      version: expected.version + 1,
      trustedFactorIds: [],
    });
    expect(await peopleService.clearPasswordExpiry(userId, expected)).toBe(false);
  });

  it("lets exactly one of two concurrent uses through", async () => {
    const { userId, expected } = await expired();
    const results = await Promise.all([
      peopleService.clearPasswordExpiry(userId, expected),
      peopleService.clearPasswordExpiry(userId, expected),
    ]);
    expect(results.sort()).toEqual([false, true]);
  });

  it.each([
    [
      "another version",
      (e: { expiresAt: Date; version: number }) => ({ ...e, version: e.version + 1 }),
    ],
    [
      "another expiry",
      (e: { expiresAt: Date; version: number }) => ({
        ...e,
        expiresAt: new Date(e.expiresAt.getTime() + 1),
      }),
    ],
  ])("leaves it when the entry holds %s", async (_case, change) => {
    const { userId, expected } = await expired();
    expect(await peopleService.clearPasswordExpiry(userId, change(expected))).toBe(false);
    expect(await trustOf(userId)).toMatchObject({ passwordExpiresAt: expected.expiresAt });
  });

  it("allows it only before the deadline, checked on both sides of it", async () => {
    const { userId, expected } = await expired();
    // One second before the deadline: still in time.
    const soon = new Date(Date.now() + 1_000);
    await root
      .collection(collections.factorTrust)
      .updateOne({ _id: userId as never }, { $set: { passwordExpiresAt: soon } });
    expect(await peopleService.clearPasswordExpiry(userId, { ...expected, expiresAt: soon })).toBe(
      true,
    );

    // A deadline that has just passed: refused, and the entry left as it was.
    const late = await expired();
    const past = new Date(Date.now() - 1_000);
    await root
      .collection(collections.factorTrust)
      .updateOne({ _id: late.userId as never }, { $set: { passwordExpiresAt: past } });
    expect(
      await peopleService.clearPasswordExpiry(late.userId, { ...late.expected, expiresAt: past }),
    ).toBe(false);
    expect(await trustOf(late.userId)).toMatchObject({ passwordExpiresAt: past });
  });

  it("leaves it once a factor is trusted again", async () => {
    const { userId, expected } = await expired();
    await root
      .collection(collections.factorTrust)
      .updateOne({ _id: userId as never }, { $set: { trustedFactorIds: [uuid()] } });
    expect(await peopleService.clearPasswordExpiry(userId, expected)).toBe(false);
  });

  it("refuses an expected value that is not an expiry and a version", async () => {
    const { userId } = await expired();
    await expect(
      peopleService.clearPasswordExpiry(userId, { expiresAt: "tomorrow", version: 1 } as never),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("the people admin and the registry", () => {
  it("may update entries but not read, create or remove them", async () => {
    const registry = (await db.as("peopleAdmin")).collection(collections.factorTrust);
    await expect(registry.findOne({})).rejects.toMatchObject(unauthorized);
    await expect(
      registry.insertOne({
        _id: uuid() as never,
        trustedFactorIds: [],
        updatedAt: new Date(),
        version: 1,
      }),
    ).rejects.toMatchObject(unauthorized);
    await expect(registry.deleteOne({ _id: uuid() as never })).rejects.toMatchObject(unauthorized);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
