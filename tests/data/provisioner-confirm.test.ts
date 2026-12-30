import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

import { resetMarginMs } from "@/lib/auth/provisioning";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { resetMarginSeconds, secondFactorState } from "@/lib/data/internal/policy";
import { createProvisioner, type Provisioner } from "@/lib/data/internal/provisioner/provisioner";
import { seedOrganisation } from "@/lib/data/internal/seed/seed";

import { createTestDatabase, type TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * The provisioner's half of confirm-enrolment on a seeded database: the factor is added by the
 * registry entry's version, beside any stale ids, and audited, only if the newest grant and use,
 * read again in the same transaction, show it was set up through the app with the newest code.
 */

let db: TestDatabase;
let root: Db;
let provisioner: Provisioner;
const trust = () => root.collection<Document>(collections.factorTrust);
const events = () => root.collection<Document>(collections.auditEvents);
const uses = () => root.collection<Document>(collections.enrolmentGrantUses);

beforeAll(async () => {
  db = await createTestDatabase(import.meta.url);
  root = await db.as("root");
  await seedOrganisation(inject("mongoRootUrl"), db.name, {});
  provisioner = createProvisioner({
    client: (await db.as("provisioner")).client,
    database: db.name,
  });
});

afterAll(async () => {
  await db?.drop();
});

/** A new active HR member on an unclaimed person; creating them issues a provision grant. */
async function hrMember(): Promise<string> {
  const person = await root
    .collection(collections.people)
    .findOne({ authUserId: { $exists: false }, managerId: { $ne: null } });
  const userId = randomUUID();
  await provisioner.setMembership(userId, { personId: String(person!._id), role: "hr" });
  return userId;
}

const newestGrant = (target: string) =>
  root
    .collection(collections.enrolmentGrants)
    .findOne({ authUserId: target }, { sort: { createdAt: -1, _id: -1 } });

/**
 * Records the member's setup with a grant (their newest unless given), as the page does, and
 * returns the step the command would pass.
 */
async function setUp(
  target: string,
  use: { factorId?: string; grant?: Document | null; usedAt?: Date } = {},
) {
  const { trust: entry } = await provisioner.enrolmentContext(target);
  const grant = use.grant ?? (await newestGrant(target));
  const factorId = randomUUID();
  const usedAt = use.usedAt ?? new Date();
  await uses().insertOne({
    _id: grant!._id,
    authUserId: target,
    factorId: use.factorId ?? factorId,
    usedAt,
  });
  return {
    factorId,
    factorCreatedAt: new Date(usedAt.getTime() - 30_000),
    version: entry?.version ?? null,
  };
}

async function refusedLeavesEntry(
  target: string,
  operator: string | null,
  step: object,
  match: object,
) {
  const before = await trust().findOne({ _id: target as never });
  const confirmed = { action: "factor.confirmed", "target.id": target };
  const eventsBefore = await events().countDocuments(confirmed);
  await expect(provisioner.confirmEnrolment(target, operator, step as never)).rejects.toMatchObject(
    match,
  );
  expect(await trust().findOne({ _id: target as never })).toEqual(before);
  expect(await events().countDocuments(confirmed)).toBe(eventsBefore);
}
const conflict = (message: string) => ({
  code: "conflict",
  message: expect.stringContaining(message),
});

describe("confirming an enrolment in the trust registry", () => {
  // First, while the seeded database has no other HR member.
  it("records a bootstrap for the sole HR member, creating their entry", async () => {
    const target = await hrMember();
    const step = await setUp(target);
    expect(step.version).toBeNull();
    await expect(provisioner.confirmEnrolment(target, null, step)).resolves.toEqual({
      bootstrap: true,
    });
    expect(await trust().findOne({ _id: target as never })).toMatchObject({
      trustedFactorIds: [step.factorId],
      version: 1,
    });
    const event = await events().findOne({ action: "factor.confirmed", "target.id": target });
    expect(event?.after).toMatchObject({ operator: "none", bootstrap: true, reason: "provision" });
  });

  it("keeps a stale id, moves the version, audits, and the session rule then trusts the factor", async () => {
    const [target, operator] = [await hrMember(), await hrMember()];
    const stale = randomUUID();
    await provisioner.trustFactors(target, [stale]);
    const step = await setUp(target);
    await expect(provisioner.confirmEnrolment(target, operator, step)).resolves.toEqual({
      bootstrap: false,
    });
    const entry = await trust().findOne({ _id: target as never });
    expect(entry).toMatchObject({ trustedFactorIds: [stale, step.factorId], version: 2 });
    const event = await events().findOne({ action: "factor.confirmed", "target.id": target });
    expect(event).toMatchObject({
      before: { version: 1, trustedFactorIds: [stale] },
      after: { factorId: step.factorId, operator, operatorDeclared: true },
    });
    const verifiedFactors = [{ id: step.factorId, type: "totp" }];
    const session = { aal: "aal2", verifiedFactors, issuedAt: Date.now() / 1000 };
    expect(secondFactorState(session as never, entry as never)).toBe("ok");

    // A second factor verified in Auth while the operator answered is not trusted: the account
    // needs a reset rather than reaching HR pages.
    const drifted = {
      ...session,
      verifiedFactors: [...verifiedFactors, { id: randomUUID(), type: "totp" }],
    };
    expect(secondFactorState(drifted as never, entry as never)).toBe("reset-needed");
  });

  it("refuses a factor planted with no use record", async () => {
    const [target, operator] = [await hrMember(), await hrMember()];
    const { trust: entry } = await provisioner.enrolmentContext(target);
    const step = {
      factorId: randomUUID(),
      factorCreatedAt: new Date(),
      version: entry?.version ?? null,
    };
    await refusedLeavesEntry(target, operator, step, conflict("no setup"));
  });

  it("refuses a use that names another factor", async () => {
    const [target, operator] = [await hrMember(), await hrMember()];
    const step = await setUp(target, { factorId: randomUUID() });
    await refusedLeavesEntry(target, operator, step, conflict("no setup"));
  });

  it("refuses when a newer code was issued after the setup, read again at write time", async () => {
    const [target, operator] = [await hrMember(), await hrMember()];
    const step = await setUp(target);
    await provisioner.enrolmentGrant(target, operator, []);
    await refusedLeavesEntry(target, operator, step, conflict("not the newest"));
  });

  it("refuses an older code spent after a newer one was issued, as the web's gap allows", async () => {
    const [target, operator] = [await hrMember(), await hrMember()];
    const older = await newestGrant(target);
    await provisioner.enrolmentGrant(target, operator, []);
    // The page's re-check saw the older grant; its use record lands after the newer code exists.
    const step = await setUp(target, { grant: older });
    await refusedLeavesEntry(target, operator, step, conflict("not the newest"));
  });

  it("refuses a setup with a code from before a reset that has not completed", async () => {
    const [target, operator] = [await hrMember(), await hrMember()];
    const requestId = randomUUID();
    await provisioner.authenticatorReset(target, operator, {
      stage: "requested",
      requestId,
      factorIds: [],
    });
    // Until the reset completes and issues its own code, the provision code is still the newest.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const step = await setUp(target);
    await refusedLeavesEntry(target, operator, step, conflict("predates the last reset"));
  });

  it("refuses a setup dated at the last reset, even with the reset's own code", async () => {
    const [target, operator] = [await hrMember(), await hrMember()];
    const requestId = randomUUID();
    await provisioner.authenticatorReset(target, operator, {
      stage: "requested",
      requestId,
      factorIds: [],
    });
    await provisioner.authenticatorReset(target, operator, {
      stage: "completed",
      requestId,
      factorsRemoved: 0,
    });
    // The reset's code postdates resetAt; a use dated exactly at resetAt (within the validator's
    // 5 s) is still not after it.
    const { trust: entry } = await provisioner.enrolmentContext(target);
    const step = await setUp(target, { usedAt: entry!.resetAt });
    await refusedLeavesEntry(target, operator, step, conflict("came before the last reset"));
  });

  it("refuses a factor created more than 2 minutes before its use", async () => {
    const [target, operator] = [await hrMember(), await hrMember()];
    const step = await setUp(target);
    const factorCreatedAt = new Date(step.factorCreatedAt.getTime() - 120_000);
    await refusedLeavesEntry(
      target,
      operator,
      { ...step, factorCreatedAt },
      conflict("not created during"),
    );
  });

  it("refuses a confirmation after a reset meanwhile, by version", async () => {
    const [target, operator] = [await hrMember(), await hrMember()];
    await provisioner.trustFactors(target, []);
    const step = await setUp(target);
    await provisioner.authenticatorReset(target, operator, {
      stage: "requested",
      requestId: randomUUID(),
      factorIds: [],
    });
    await refusedLeavesEntry(target, operator, step, conflict("changed meanwhile"));
  });

  it("refuses the second of two confirmations from the same reading", async () => {
    const [target, operator] = [await hrMember(), await hrMember()];
    const step = await setUp(target);
    await provisioner.confirmEnrolment(target, operator, step);
    await refusedLeavesEntry(target, operator, step, conflict("changed meanwhile"));
  });

  it("refuses a full entry rather than drop a trusted id", async () => {
    const [target, operator] = [await hrMember(), await hrMember()];
    await provisioner.trustFactors(target, [randomUUID(), randomUUID()]);
    await refusedLeavesEntry(target, operator, await setUp(target), conflict("full"));
  });

  it("refuses no operator while another HR member exists, and an operator confirming themself", async () => {
    const target = await hrMember();
    const step = await setUp(target);
    await refusedLeavesEntry(target, null, step, { code: "not_authorized" });
    await refusedLeavesEntry(target, target, step, { code: "self_change" });
  });

  it("sets aside a use dated more than 5 s ahead", async () => {
    const target = await hrMember();
    const step = await setUp(target);
    const { grant } = await provisioner.enrolmentContext(target);
    const ahead = {
      authUserId: target,
      factorId: randomUUID(),
      usedAt: new Date(Date.now() + 60_000),
    };
    // The tests may not import the driver, so the new id comes from the class of one it made.
    const grantDoc = await root
      .collection(collections.enrolmentGrants)
      .findOne({ authUserId: target });
    const ObjectIdClass = grantDoc!._id.constructor as new () => never;
    await uses().insertOne({ _id: new ObjectIdClass(), ...ahead });
    const { use } = await provisioner.enrolmentContext(target);
    expect(use).toMatchObject({ grantId: grant!.grantId, factorId: step.factorId });
  });

  it("uses the session rule's margin after a reset in the command's check", () => {
    expect(resetMarginMs).toBe(resetMarginSeconds * 1000);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
