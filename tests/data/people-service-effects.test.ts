import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import type { AuthAdmin } from "@/lib/auth/admin";
import { getDatabase } from "@/lib/data/internal/client";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { AccessDenied, resolveCapabilities } from "@/lib/data/internal/policy";
import {
  actingUser,
  createPeopleService,
  createPeopleServiceWithTestHooks,
  PeopleServiceError,
  type ConcurrencyTestHooks,
  type PeopleService,
} from "@/lib/data/internal/privileged/people-service";

import { insertMembership, type TestDatabase } from "./support";
import { sessionFor, useAppDatabase } from "./access/fixtures";

/*
 * The external effects of invite, disable, enable and terminate (T8b2): the request recorded
 * before any Supabase call, one request id across an operation's events and errors, and access
 * refused before the ban, whatever Supabase does.
 */

let db: TestDatabase;
let root: Db;
let service: PeopleService;
let ObjectIdClass: new () => unknown;
const objectId = () => new ObjectIdClass() as never;

/** A stand-in for Supabase that records calls, fails on demand and can run a step on a call. */
const fake = {
  calls: [] as string[],
  failing: new Set<string>(),
  invitedId: undefined as string | undefined,
  onCall: undefined as ((call: string) => Promise<void>) | undefined,
};
async function record(name: string, userId: string): Promise<void> {
  fake.calls.push(`${name} ${userId}`);
  await fake.onCall?.(name);
  if (fake.failing.has(name)) throw new Error(`${name} failed`);
}
const auth: AuthAdmin = {
  async inviteByEmail(email) {
    await record("invite", email);
    return fake.invitedId ?? accountId();
  },
  ban: (userId) => record("ban", userId),
  unban: (userId) => record("unban", userId),
  endSessions: (userId) => record("endSessions", userId),
};

let sequence = 0;
const next = () => (++sequence).toString().padStart(4, "0");
const accountId = () => `00000000-0000-4000-8000-${next().padStart(12, "0")}`;
const tracked = () => ({ createdAt: new Date(), updatedAt: new Date(), version: 1 });

/** The organisation's single root; everyone else reports to someone. */
let top: Document;
let hr: { userId: string; user: ReturnType<typeof actingUser>; person: Document };

async function addPerson(change: Document = {}): Promise<Document> {
  const n = next();
  const person = {
    _id: objectId(),
    employeeNumber: `E-${n}`,
    name: { given: "Rowan", family: `Ellis ${n}` },
    workEmail: `person.${n}@example.com`,
    departmentId: objectId(),
    locationId: objectId(),
    jobTitle: "Benefits analyst",
    startDate: new Date("2026-01-05"),
    employmentStatus: "active",
    managerId: top?._id ?? null,
    ...tracked(),
    ...change,
  };
  await root.collection(collections.people).insertOne(person);
  return person;
}

async function addMember(membership: Document = {}, person: Document = {}) {
  const record = await addPerson(person);
  const userId = accountId();
  await insertMembership(root, {
    _id: userId,
    personId: record._id,
    role: "employee",
    status: "active",
    ...tracked(),
    ...membership,
  });
  if (!membership.status || membership.status === "active") {
    await root
      .collection(collections.people)
      .updateOne({ _id: record._id }, { $set: { authUserId: userId } });
  }
  return { userId, user: actingUser({ userId }), person: record };
}

const membershipOf = (userId: string) =>
  root.collection<{ _id: string } & Document>(collections.memberships).findOne({ _id: userId });
const personOf = (id: unknown) => root.collection(collections.people).findOne({ _id: id as never });
const eventsWith = (requestId: string) =>
  root.collection(collections.auditEvents).find({ requestId }).sort({ _id: 1 }).toArray();
const errorOf = (promise: Promise<unknown>) =>
  promise.then(
    () => new Error("resolved"),
    (error: Error) => error,
  ) as Promise<PeopleServiceError>;
/** Whether the policy module refuses the account, as every request would. */
const refused = (userId: string) =>
  resolveCapabilities(sessionFor(userId)).then(
    () => false,
    (error) => error instanceof AccessDenied,
  );
const leftOn = new Date("2026-06-30");

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const { insertedId } = await root.collection("idSource").insertOne({});
  ObjectIdClass = insertedId.constructor as new () => unknown;
  top = await addPerson({ managerId: null });
  hr = await addMember({ role: "hr", permissions: ["people.manage"] });
  service = createPeopleService({
    client: (await db.as("peopleAdmin")).client,
    database: db.name,
    auth,
  });
});

afterAll(async () => {
  await getDatabase().client.close();
  await db?.drop();
});

beforeEach(() => {
  fake.calls = [];
  fake.failing = new Set();
  fake.invitedId = undefined;
  fake.onCall = undefined;
});

describe("invite", () => {
  it("records the request before the email, and a failed email carries its request id", async () => {
    const person = await addPerson();
    fake.failing.add("invite");
    const error = await errorOf(service.invite(hr.user, String(person._id), "manager"));
    expect(error).toMatchObject({ code: "auth_failed" });

    const [requested, ...rest] = await eventsWith(error.requestId!);
    expect(rest).toEqual([]);
    expect(requested).toMatchObject({
      action: "membership.invite_requested",
      actor: { kind: "person", authUserId: hr.userId },
      target: { type: "person", id: person._id },
      before: null,
      after: { role: "manager" },
    });
    expect(
      await root.collection(collections.memberships).countDocuments({ personId: person._id }),
    ).toBe(0);
  });

  it("gives account_pending the requested event's id when the database fails after Auth", async () => {
    const person = await addPerson();
    fake.invitedId = hr.userId; // the membership insert collides, so the second transaction fails
    const error = await errorOf(service.invite(hr.user, String(person._id), "employee"));
    expect(error).toMatchObject({ code: "account_pending" });
    expect(error.message).toMatch(/request id/);
    expect((await eventsWith(error.requestId!)).map((event) => event.action)).toEqual([
      "membership.invite_requested",
    ]);
    expect(fake.calls).toEqual([`invite ${person.workEmail}`]);
  });

  it("uses the caller's request id, and refuses a malformed one before anything", async () => {
    const person = await addPerson();
    const result = await service.invite(hr.user, String(person._id), "employee", {
      requestId: "req-invite-1",
    });
    expect(result.requestId).toBe("req-invite-1");
    expect(await eventsWith("req-invite-1")).toHaveLength(3);

    const other = await addPerson();
    await expect(
      service.invite(hr.user, String(other._id), "employee", { requestId: "has space" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(fake.calls).toEqual([`invite ${person.workEmail}`]);
  });
});

describe("disable ends access whatever Supabase does (B's T8b2 note 2)", () => {
  it("commits the membership, then bans and ends the sessions, under one request id", async () => {
    const member = await addMember();
    fake.onCall = async () => {
      // Each call comes after the commit: the membership is already disabled.
      expect(await membershipOf(member.userId)).toMatchObject({ status: "disabled" });
    };
    const { requestId } = await service.disable(hr.user, member.userId, 1);
    expect(fake.calls).toEqual([`ban ${member.userId}`, `endSessions ${member.userId}`]);
    expect((await eventsWith(requestId)).map((event) => event.action)).toEqual([
      "membership.status",
    ]);
  });

  it.each([[["ban"]], [["endSessions"]], [["ban", "endSessions"]]])(
    "runs both calls when %j fails, and reports every failure as ban_pending",
    async (failing) => {
      const member = await addMember();
      for (const name of failing) fake.failing.add(name);
      const error = await errorOf(service.disable(hr.user, member.userId, 1));

      expect(error).toMatchObject({ code: "ban_pending" });
      expect(fake.calls).toEqual([`ban ${member.userId}`, `endSessions ${member.userId}`]);
      expect(error.message).toContain("npm run auth:provision -- disable <email>");
      if (failing.includes("ban")) expect(error.message).toContain("the sign-in ban");
      if (failing.includes("endSessions")) expect(error.message).toContain("ending the sessions");
      expect(await eventsWith(error.requestId!)).toHaveLength(1);
      expect(await refused(member.userId)).toBe(true);
    },
  );

  it("finishes on a second disable after a failed ban: it bans and ends sessions (note 4)", async () => {
    const member = await addMember();
    fake.failing.add("ban");
    await expect(service.disable(hr.user, member.userId, 1)).rejects.toMatchObject({
      code: "ban_pending",
    });
    fake.failing.clear();
    fake.calls = [];
    await expect(service.disable(hr.user, member.userId, 2)).resolves.toMatchObject({
      version: 2,
    });
    expect(fake.calls).toEqual([`ban ${member.userId}`, `endSessions ${member.userId}`]);
  });
});

describe("enable", () => {
  it("records the request before the unban", async () => {
    const member = await addMember({ status: "disabled" });
    fake.onCall = async () => {
      const events = await root
        .collection(collections.auditEvents)
        .find({ "target.id": member.userId })
        .toArray();
      expect(events.map((event) => event.action)).toEqual(["membership.enable_requested"]);
    };
    const { requestId } = await service.enable(hr.user, member.userId, 1);
    expect((await eventsWith(requestId)).map((event) => event.action)).toEqual([
      "membership.enable_requested",
      "membership.status",
    ]);
  });

  // B's T8b2 note 5: the unban succeeds, the database then fails, and the account stays refused.
  it("fails closed: unbanned, but the membership still disabled and every request refused", async () => {
    const member = await addMember({ status: "disabled" });
    fake.onCall = async () => {
      await root
        .collection<{ _id: string } & Document>(collections.memberships)
        .updateOne({ _id: member.userId }, { $inc: { version: 1 } });
    };
    const error = await errorOf(service.enable(hr.user, member.userId, 1));
    expect(error).toMatchObject({ code: "conflict" });
    expect(fake.calls).toEqual([`unban ${member.userId}`]);
    expect(await membershipOf(member.userId)).toMatchObject({ status: "disabled" });
    expect(await refused(member.userId)).toBe(true);
    expect((await eventsWith(error.requestId!)).map((event) => event.action)).toEqual([
      "membership.enable_requested",
    ]);
  });
});

describe("terminate", () => {
  it("disables the membership in the same transaction, then bans and ends the sessions", async () => {
    const member = await addMember();
    fake.onCall = async () => {
      expect(await personOf(member.person._id)).toMatchObject({ employmentStatus: "terminated" });
      expect(await membershipOf(member.userId)).toMatchObject({ status: "disabled" });
    };
    const result = await service.terminate(hr.user, String(member.person._id), 1, { leftOn });
    expect(result).toEqual({ version: 2, requestId: result.requestId });
    expect(fake.calls).toEqual([`ban ${member.userId}`, `endSessions ${member.userId}`]);
    expect(await personOf(member.person._id)).toMatchObject({ leftOn, version: 2 });
    expect((await eventsWith(result.requestId)).map((event) => event.action)).toEqual([
      "person.update",
      "membership.status",
    ]);
    expect(await refused(member.userId)).toBe(true);
  });

  // B's T8b2 note 1: the leaving branch hands the reports over; the membership change does not.
  it("hands each report over once, with one event each, under the request id", async () => {
    const lead = await addMember({ role: "manager" });
    const successor = await addMember({ role: "manager" });
    const reports = [
      await addPerson({ managerId: lead.person._id }),
      await addPerson({ managerId: lead.person._id }),
    ];
    const { requestId } = await service.terminate(hr.user, String(lead.person._id), 1, {
      leftOn,
      reassignTo: String(successor.person._id),
    });
    for (const report of reports) {
      expect(await personOf(report._id)).toMatchObject({
        managerId: successor.person._id,
        version: 2,
      });
      const moves = await root
        .collection(collections.auditEvents)
        .find({ "target.id": report._id })
        .toArray();
      expect(moves).toHaveLength(1);
      expect(moves[0]).toMatchObject({ requestId, after: { managerId: successor.person._id } });
    }
    expect(await eventsWith(requestId)).toHaveLength(4);
  });

  it("makes no Supabase call for a person without a membership", async () => {
    const person = await addPerson();
    await service.terminate(hr.user, String(person._id), 1, { leftOn });
    expect(fake.calls).toEqual([]);
  });

  it("reports ban_pending with access already refused when the ban fails", async () => {
    const member = await addMember();
    fake.failing.add("ban");
    const error = await errorOf(
      service.terminate(hr.user, String(member.person._id), 1, { leftOn }),
    );
    expect(error).toMatchObject({ code: "ban_pending" });
    expect(fake.calls).toEqual([`ban ${member.userId}`, `endSessions ${member.userId}`]);
    expect(await eventsWith(error.requestId!)).toHaveLength(2);
    expect(await refused(member.userId)).toBe(true);
  });

  it.each([
    ["their own employment", () => hr.person, "self_change"],
    ["the organisation's root", () => top, "root_change"],
  ])("refuses %s, writing nothing and calling nothing", async (_case, target, code) => {
    const error = await errorOf(service.terminate(hr.user, String(target()._id), 1, { leftOn }));
    expect(error).toMatchObject({ code });
    expect(await eventsWith(error.requestId!)).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("refuses a grant holder, writing nothing and calling nothing", async () => {
    const holder = await addMember({ role: "hr", permissions: ["people.manage"] });
    const error = await errorOf(
      service.terminate(hr.user, String(holder.person._id), 1, { leftOn }),
    );
    expect(error).toMatchObject({ code: "revoke_first" });
    expect(await personOf(holder.person._id)).toMatchObject({ employmentStatus: "active" });
    expect(fake.calls).toEqual([]);
  });

  // B's T8b2 note 3: the membership version is the one read in the same transaction.
  it("retries over a concurrent membership change instead of failing on a stale version", async () => {
    const member = await addMember();
    let attempts = 0;
    const hooks: ConcurrencyTestHooks = {
      attempt: () => void (attempts += 1),
      beforeGuard: async () => {
        if (attempts > 1) return;
        await root
          .collection<{ _id: string } & Document>(collections.memberships)
          .updateOne({ _id: member.userId }, { $set: { role: "manager" }, $inc: { version: 1 } });
      },
    };
    const hooked = createPeopleServiceWithTestHooks(
      { client: (await db.connect("peopleAdmin")).client, database: db.name, auth },
      hooks,
    );
    const { requestId } = await hooked.terminate(hr.user, String(member.person._id), 1, {
      leftOn,
    });
    expect(attempts).toBe(2);
    expect(await membershipOf(member.userId)).toMatchObject({
      role: "manager",
      status: "disabled",
      version: 3,
    });
    const [change] = (await eventsWith(requestId)).filter(
      (event) => event.action === "membership.status",
    );
    expect(change).toMatchObject({ before: { version: 2 }, after: { version: 3 } });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
