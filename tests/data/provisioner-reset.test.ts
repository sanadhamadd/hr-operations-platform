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
 * The trust registry entry an authenticator reset writes, and how its password expiry is used:
 * written in the reset's "requested" transaction, before anything is removed; the expiry only with
 * expirePassword, as a 24-hour deadline; used once, by the people admin inserting a use record
 * whose unique _id is the compare-and-set. The people admin has no action on the registry itself.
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

describe("using a password expiry", () => {
  async function expired(): Promise<{ userId: string; expiresAt: Date }> {
    const userId = await member("hr");
    await requestReset(userId, true);
    return { userId, expiresAt: (await trustOf(userId))!.passwordExpiresAt as Date };
  }

  const usesOf = (userId: string) =>
    root
      .collection<{ _id: string } & Document>(collections.passwordExpiryUses)
      .find({ _id: { $regex: `^${userId}:` } })
      .toArray();

  it("records its use once, leaving the registry entry as it was", async () => {
    const { userId, expiresAt } = await expired();
    const entry = await trustOf(userId);
    expect(await peopleService.usePasswordExpiry(userId, expiresAt)).toBe(true);
    const uses = await usesOf(userId);
    expect(uses).toEqual([{ _id: `${userId}:${expiresAt.getTime()}`, usedAt: expect.any(Date) }]);
    expect(await trustOf(userId)).toEqual(entry);
    expect(await peopleService.usePasswordExpiry(userId, expiresAt)).toBe(false);
    expect(await usesOf(userId)).toHaveLength(1);
  });

  it("lets exactly one of two concurrent uses through", async () => {
    const { userId, expiresAt } = await expired();
    const results = await Promise.all([
      peopleService.usePasswordExpiry(userId, expiresAt),
      peopleService.usePasswordExpiry(userId, expiresAt),
    ]);
    expect(results.sort()).toEqual([false, true]);
    expect(await usesOf(userId)).toHaveLength(1);
  });

  it("allows it only before the deadline, checked on both sides of it", async () => {
    const { userId } = await expired();
    expect(await peopleService.usePasswordExpiry(userId, new Date(Date.now() + 1_000))).toBe(true);
    expect(await peopleService.usePasswordExpiry(userId, new Date(Date.now() - 1_000))).toBe(false);
    expect(await usesOf(userId)).toHaveLength(1);
  });

  it("gives a later reset's expiry a use of its own", async () => {
    const { userId, expiresAt } = await expired();
    expect(await peopleService.usePasswordExpiry(userId, expiresAt)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await requestReset(userId, true);
    const later = (await trustOf(userId))!.passwordExpiresAt as Date;
    expect(later.getTime()).toBeGreaterThan(expiresAt.getTime());
    expect(await peopleService.usePasswordExpiry(userId, later)).toBe(true);
    expect(await usesOf(userId)).toHaveLength(2);
  });

  it("refuses an expiry that is not a date", async () => {
    const { userId } = await expired();
    await expect(
      peopleService.usePasswordExpiry(userId, "tomorrow" as never),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("the use records' validator", () => {
  const records = () => root.collection<{ _id: string } & Document>(collections.passwordExpiryUses);

  it("takes an account id, a deadline in milliseconds and the time of use", async () => {
    await expect(
      records().insertOne({ _id: `${uuid()}:1800000000000`, usedAt: new Date() }),
    ).resolves.toMatchObject({ acknowledged: true });
  });

  it.each([
    ["an _id without a deadline", { _id: uuid(), usedAt: new Date() }],
    ["an _id that is not an account id", { _id: "someone:1800000000000", usedAt: new Date() }],
    ["a use without its time", { _id: `${uuid()}:1800000000001` }],
    ["a field it does not know", { _id: `${uuid()}:1800000000002`, usedAt: new Date(), by: "x" }],
  ])("refuses %s", async (_case, record) => {
    await expect(records().insertOne(record as never)).rejects.toMatchObject(validationFailed);
  });
});

describe("the people admin", () => {
  it("has no action at all on the trust registry", async () => {
    const registry = (await db.as("peopleAdmin")).collection<{ _id: string } & Document>(
      collections.factorTrust,
    );
    const target = await member("hr");
    await provisioner.trustFactors(target, [uuid()]);
    await expect(registry.findOne({})).rejects.toMatchObject(unauthorized);
    await expect(
      registry.insertOne({ _id: uuid(), trustedFactorIds: [], updatedAt: new Date(), version: 1 }),
    ).rejects.toMatchObject(unauthorized);
    // The update that would defeat the second factor: refused.
    await expect(
      registry.updateOne({ _id: target }, { $set: { trustedFactorIds: [uuid()] } }),
    ).rejects.toMatchObject(unauthorized);
    await expect(registry.deleteOne({ _id: target })).rejects.toMatchObject(unauthorized);
  });

  it("may insert use records but not read, change or remove them", async () => {
    const uses = (await db.as("peopleAdmin")).collection<{ _id: string } & Document>(
      collections.passwordExpiryUses,
    );
    const _id = `${uuid()}:1800000000003`;
    await expect(uses.insertOne({ _id, usedAt: new Date() })).resolves.toMatchObject({
      acknowledged: true,
    });
    await expect(uses.findOne({ _id })).rejects.toMatchObject(unauthorized);
    await expect(uses.updateOne({ _id }, { $set: { usedAt: new Date() } })).rejects.toMatchObject(
      unauthorized,
    );
    await expect(uses.deleteOne({ _id })).rejects.toMatchObject(unauthorized);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
