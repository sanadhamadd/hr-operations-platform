import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

import type { AuthAdmin } from "@/lib/auth/admin";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  actingUser,
  createPeopleServiceWithTestHooks,
} from "@/lib/data/internal/privileged/people-service";
import {
  inProvisionerTransaction,
  inTransaction,
} from "@/lib/data/internal/privileged/transaction";
import {
  createProvisioner,
  createProvisionerWithTestHooks,
  type Provisioner,
} from "@/lib/data/internal/provisioner/provisioner";
import { seedOrganisation } from "@/lib/data/internal/seed/seed";

import { createTestDatabase, type TestDatabase } from "./support";

// The account operations module is server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

/*
 * The provisioner's command-line helpers on a freshly seeded database: lookups, the first HR
 * member (Hunter T6a3 L3), the audited authenticator reset, trusting an hr account's
 * authenticators, and a grant forced to overlap a termination of the same person (Hunter T6a3 L4).
 */

let db: TestDatabase;
let root: Db;
let provisioner: Provisioner;
let sequence = 0;
const uuid = () => `00000000-0000-4000-8000-${(++sequence).toString().padStart(12, "0")}`;
const people = () => root.collection<Document>(collections.people);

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

const seededRoot = async () => (await people().findOne({ managerId: null }))!;
const newPerson = (n: string, managerId: string) => ({
  employeeNumber: `NEW-${n}`,
  workEmail: `new.${n}@example.com`,
  name: { given: "Rowan", family: `Ellis ${n}` },
  jobTitle: "HR partner",
  departmentId: "",
  locationId: "",
  startDate: new Date("2026-02-02"),
  managerId,
});

describe("the first HR member of a seeded database (Hunter T6a3 L3)", () => {
  it("attaches to the seeded root, is granted, and only then can people be added", async () => {
    const rootPerson = await seededRoot();
    const departmentId = (await provisioner.findCode("department", "EXE"))!;
    const locationId = (await root.collection(collections.locations).findOne({}))!._id.toString();
    const first = { ...newPerson("1", String(rootPerson._id)), departmentId, locationId };

    // Nobody has a membership yet, so the root is no valid manager for a new person.
    await expect(provisioner.ensurePerson(first)).rejects.toMatchObject({
      code: "invalid_reference",
    });

    // create <email> hr --person <root's number>, then grant <email>.
    const firstHr = uuid();
    const found = await provisioner.findPerson({ employeeNumber: rootPerson.employeeNumber });
    expect(found).toEqual({ personId: String(rootPerson._id) });
    await provisioner.setMembership(firstHr, { personId: found!.personId, role: "hr" });
    await provisioner.grant(firstHr);
    expect(await provisioner.findMembership(firstHr)).toEqual({ role: "hr", status: "active" });

    // Now a second HR member can be placed under the first, given an account and granted.
    const { personId } = await provisioner.ensurePerson(first);
    const secondHr = uuid();
    await provisioner.setMembership(secondHr, { personId, role: "hr" });
    await provisioner.grant(secondHr);
    await expect(provisioner.findPerson({ workEmail: first.workEmail })).resolves.toEqual({
      personId,
      authUserId: secondHr,
    });
  });

  it("finds nothing for unknown codes, numbers and accounts", async () => {
    await expect(provisioner.findCode("location", "NOPE")).resolves.toBeNull();
    await expect(provisioner.findPerson({ employeeNumber: "NOPE-1" })).resolves.toBeNull();
    await expect(provisioner.findMembership(uuid())).resolves.toBeNull();
  });
});

describe("the authenticator reset record (owner default 1, Engineer A's note 2)", () => {
  async function hrMember(change: Document = {}) {
    const holder = await people().findOne({
      authUserId: { $exists: false },
      managerId: { $ne: null },
    });
    const userId = uuid();
    await provisioner.setMembership(userId, { personId: String(holder!._id), role: "hr" });
    if (Object.keys(change).length) {
      await root
        .collection(collections.memberships)
        .updateOne({ _id: userId as never }, { $set: change });
    }
    return userId;
  }

  it("records the request and its outcome, with the declared operator, under one request id", async () => {
    const target = await hrMember();
    const operator = await hrMember();
    const requestId = "11111111-1111-4111-8111-111111111111";
    const factorId = "22222222-2222-4222-8222-222222222222";
    await provisioner.authenticatorReset(target, operator, {
      stage: "requested",
      requestId,
      factorIds: [factorId],
    });
    await provisioner.authenticatorReset(target, operator, {
      stage: "completed",
      requestId,
      factorsRemoved: 1,
    });
    const events = await root
      .collection(collections.auditEvents)
      .find({ requestId })
      .sort({ _id: 1 })
      .toArray();
    expect(events).toMatchObject([
      {
        action: "membership.authenticator_reset_requested",
        actor: { kind: "cli" },
        target: { type: "membership", id: target },
        after: { operator, operatorDeclared: true, factorIds: [factorId] },
      },
      {
        action: "membership.authenticator_reset",
        after: { operator, operatorDeclared: true, factorsRemoved: 1 },
      },
      // The outcome comes with the reset grant, in the same transaction.
      {
        action: "membership.enrolment_grant",
        target: { type: "membership", id: target },
        after: { reason: "reset", issuedBy: operator },
      },
    ]);
  });

  it.each([
    ["a target who is not hr", { role: "manager" }, "target"],
    ["a disabled operator", { status: "disabled" }, "operator"],
  ])("refuses %s", async (_case, change, who) => {
    const target = await hrMember(who === "target" ? change : {});
    const operator = await hrMember(who === "operator" ? change : {});
    await expect(
      provisioner.authenticatorReset(target, operator, {
        stage: "requested",
        requestId: "33333333-3333-4333-8333-333333333333",
        factorIds: [],
      }),
    ).rejects.toMatchObject({
      code: "not_authorized",
    });
  });

  it("refuses an operator resetting their own authenticator", async () => {
    const member = await hrMember();
    await expect(
      provisioner.authenticatorReset(member, member, {
        stage: "completed",
        requestId: "44444444-4444-4444-8444-444444444444",
        factorsRemoved: 0,
      }),
    ).rejects.toMatchObject({
      code: "self_change",
    });
  });
});

describe("trusting an hr account's authenticators (T10a1b)", () => {
  async function member(role: "hr" | "manager") {
    const holder = await people().findOne({
      authUserId: { $exists: false },
      managerId: { $ne: null },
    });
    const userId = uuid();
    await provisioner.setMembership(userId, { personId: String(holder!._id), role });
    return userId;
  }
  const trust = (userId: string) =>
    root.collection<Document>(collections.factorTrust).findOne({ _id: userId as never });

  const events = (userId: string) =>
    root
      .collection(collections.auditEvents)
      .find({ action: "membership.factor_trust", "target.id": userId })
      .sort({ _id: 1 })
      .toArray();

  it("sets resetAt when given a date, and keeps it when a later call leaves it out", async () => {
    const userId = await member("hr");
    const [first, second] = [uuid(), uuid()];
    const resetAt = new Date("2026-11-30T10:00:00Z");

    expect(await provisioner.trustFactors(userId, [first], { resetAt })).toEqual({ version: 1 });
    expect(await trust(userId)).toMatchObject({ trustedFactorIds: [first], resetAt, version: 1 });

    // Adding a second authenticator must not reopen tokens issued before the reset (Hunter
    // T10a1b M1).
    expect(await provisioner.trustFactors(userId, [first, second])).toEqual({ version: 2 });
    expect(await trust(userId)).toMatchObject({
      trustedFactorIds: [first, second],
      resetAt,
      version: 2,
    });

    // Both sides of the record carry the ids and resetAt (Hunter T10a1b L4).
    expect(await events(userId)).toMatchObject([
      {
        actor: { kind: "cli" },
        before: null,
        after: { version: 1, trustedFactorIds: [first], resetAt },
      },
      {
        before: { version: 1, trustedFactorIds: [first], resetAt },
        after: { version: 2, trustedFactorIds: [first, second], resetAt },
      },
    ]);
  });

  it("replaces resetAt with a later date", async () => {
    const userId = await member("hr");
    const factor = uuid();
    const earlier = new Date("2026-11-30T10:00:00Z");
    const later = new Date("2026-12-01T10:00:00Z");
    await provisioner.trustFactors(userId, [factor], { resetAt: earlier });
    expect(await provisioner.trustFactors(userId, [factor], { resetAt: later })).toEqual({
      version: 2,
    });
    expect(await trust(userId)).toMatchObject({ resetAt: later, version: 2 });
  });

  it("clears resetAt only when asked with null", async () => {
    const userId = await member("hr");
    const factor = uuid();
    const resetAt = new Date("2026-11-30T10:00:00Z");
    await provisioner.trustFactors(userId, [factor], { resetAt });

    expect(await provisioner.trustFactors(userId, [factor], { resetAt: null })).toEqual({
      version: 2,
    });
    const entry = await trust(userId);
    expect(entry).toMatchObject({ trustedFactorIds: [factor], version: 2 });
    expect(entry).not.toHaveProperty("resetAt");
    const [, cleared] = await events(userId);
    expect(cleared).toMatchObject({ before: { resetAt }, after: { version: 2 } });
    expect(cleared.after).not.toHaveProperty("resetAt");

    // On a new entry, null simply writes none.
    const fresh = await member("hr");
    await provisioner.trustFactors(fresh, [uuid()], { resetAt: null });
    expect(await trust(fresh)).not.toHaveProperty("resetAt");
  });

  it("refuses an account that is not hr, and writes nothing", async () => {
    const userId = await member("manager");
    await expect(provisioner.trustFactors(userId, [uuid()])).rejects.toMatchObject({
      code: "not_authorized",
    });
    expect(await trust(userId)).toBeNull();
  });

  it.each([
    ["three factors", () => [uuid(), uuid(), uuid()]],
    [
      "a repeated factor",
      () => ["55555555-5555-4555-8555-555555555555", "55555555-5555-4555-8555-555555555555"],
    ],
    ["an id that is not a uuid", () => ["not-a-factor"]],
  ])("refuses %s", async (_case, ids) => {
    const userId = await member("hr");
    await expect(provisioner.trustFactors(userId, ids())).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(await trust(userId)).toBeNull();
  });

  it("refuses a resetAt that is not a date", async () => {
    const userId = await member("hr");
    for (const resetAt of [new Date("not a date"), "2026-11-30" as unknown as Date]) {
      await expect(provisioner.trustFactors(userId, [uuid()], { resetAt })).rejects.toMatchObject({
        code: "invalid_input",
      });
    }
    expect(await trust(userId)).toBeNull();
  });
});

/** A one-shot latch whose wait fails with its name instead of hanging. */
function latch(name: string, timeoutMs = 5_000) {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return {
    open: () => open(),
    async wait() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${name}`)), timeoutMs);
      });
      try {
        await Promise.race([opened, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

const auth: AuthAdmin = {
  inviteByEmail: vi.fn(),
  ban: vi.fn(),
  unban: vi.fn(),
  endSessions: vi.fn(),
};
const leaving = { employmentStatus: "terminated" as const, leftOn: new Date("2026-06-30") };

/**
 * T1, the command line, grants X: it has read that X's person is current and holds no grant, then
 * waits. T2, in the application, terminates X: it sees no grant and commits. T1 then goes on from
 * its old snapshot, in which X is still current.
 */
describe("a command-line grant while the application terminates the same person (Hunter T6a3 L4)", () => {
  async function setting() {
    const actor = uuid();
    const x = uuid();
    const [actorPerson, xPerson] = await people()
      .find({ authUserId: { $exists: false }, managerId: { $ne: null } })
      .limit(2)
      .toArray();
    await provisioner.setMembership(actor, { personId: String(actorPerson._id), role: "hr" });
    await provisioner.grant(actor);
    await provisioner.setMembership(x, { personId: String(xPerson._id), role: "hr" });
    // X manages nobody, so the termination needs no hand-over.
    await people().updateMany({ managerId: xPerson._id }, { $set: { managerId: actorPerson._id } });
    return { actor, x, xPerson };
  }
  const terminatedHolders = async (x: string, personId: unknown) => {
    const grant = await root
      .collection<Document>(collections.permissions)
      .findOne({ _id: x as never });
    const person = await people().findOne({ _id: personId as never });
    return grant?.grants?.includes("people.manage") && person?.employmentStatus === "terminated"
      ? 1
      : 0;
  };

  it("with the guard: the grant is retried and refused, and no leaver holds a grant", async () => {
    const { actor, x, xPerson } = await setting();
    const t1Read = latch("T1 to read");
    const t2Committed = latch("T2 to commit");
    let t1Attempts = 0;

    const cli = createProvisionerWithTestHooks(
      { client: (await db.connect("provisioner")).client, database: db.name },
      {
        attempt: () => void (t1Attempts += 1),
        beforeGuard: async () => {
          if (t1Attempts > 1) return;
          t1Read.open();
          await t2Committed.wait();
        },
      },
    );
    const service = createPeopleServiceWithTestHooks(
      { client: (await db.connect("peopleAdmin")).client, database: db.name, auth },
      {},
    );

    const grant = cli.grant(x);
    await t1Read.wait();
    await service.updatePerson(
      actingUser({ userId: actor }),
      String(xPerson._id),
      xPerson.version + 1,
      leaving,
      { statusChange: { from: ["active", "on_leave"], to: ["terminated"] } },
    );
    t2Committed.open();

    // The grant's guard write conflicts with the termination; on the retry X has left.
    await expect(grant).rejects.toMatchObject({ code: "invalid_input" });
    expect(t1Attempts).toBe(2);
    expect(await terminatedHolders(x, xPerson._id)).toBe(0);
  });

  it("with the guard: a grant against a service demotion is retried and refused too", async () => {
    const { actor, x } = await setting();
    const t1Read = latch("T1 to read");
    const t2Committed = latch("T2 to commit");
    let t1Attempts = 0;
    const cli = createProvisionerWithTestHooks(
      { client: (await db.connect("provisioner")).client, database: db.name },
      {
        attempt: () => void (t1Attempts += 1),
        beforeGuard: async () => {
          if (t1Attempts > 1) return;
          t1Read.open();
          await t2Committed.wait();
        },
      },
    );
    const service = createPeopleServiceWithTestHooks(
      { client: (await db.connect("peopleAdmin")).client, database: db.name, auth },
      {},
    );

    const grant = cli.grant(x);
    await t1Read.wait();
    await service.setRole(actingUser({ userId: actor }), x, 1, "manager");
    t2Committed.open();

    // On the retry X is a manager, and a grant needs an active hr membership.
    await expect(grant).rejects.toMatchObject({ code: "invalid_input" });
    expect(t1Attempts).toBe(2);
    expect(
      await root.collection<Document>(collections.permissions).findOne({ _id: x as never }),
    ).toBeNull();
  });

  it("without the guard (control): both commit, leaving a terminated person with a grant", async () => {
    const { x, xPerson } = await setting();
    const t1Read = latch("T1 to read");
    const t2Committed = latch("T2 to commit");

    // The grant's steps, minus the guard: the person is current, so write the grant.
    const grant = inProvisionerTransaction(
      (await db.connect("provisioner")).client,
      db.name,
      async (tx) => {
        const person = await tx.people.findOne({
          _id: xPerson._id,
          employmentStatus: { $ne: "terminated" },
        });
        if (!person) throw new Error("not current");
        t1Read.open();
        await t2Committed.wait();
        await tx.permissions.insertOne({
          _id: x,
          grants: ["people.manage"],
          updatedAt: new Date(),
          version: 1,
        });
      },
    );
    await t1Read.wait();
    // The termination's steps, minus the guard: no grant, so terminate.
    await inTransaction((await db.connect("peopleAdmin")).client, db.name, async (tx) => {
      if (await tx.permissions.findOne({ _id: x, grants: "people.manage" })) {
        throw new Error("revoke first");
      }
      await tx.people.updateOne({ _id: xPerson._id }, { $set: leaving, $inc: { version: 1 } });
    });
    t2Committed.open();

    await expect(grant).resolves.toBeUndefined();
    expect(await terminatedHolders(x, xPerson._id)).toBe(1);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
