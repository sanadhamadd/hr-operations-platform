import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AuthAdmin } from "@/lib/auth/admin";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  actingUser,
  createPeopleService,
  createPeopleServiceWithTestHooks,
  peopleAdminUser,
  type PeopleService,
} from "@/lib/data/internal/privileged/people-service";
import { userNames } from "@/lib/data/internal/setup";

import { createTestDatabase, insertMembership, type TestDatabase } from "./support";

// The account operations module is server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

let db: TestDatabase;
let root: Db;
let peopleAdmin: Db;
let ObjectIdClass: new () => unknown;
const objectId = () => new ObjectIdClass() as never;

beforeAll(async () => {
  db = await createTestDatabase(import.meta.url);
  root = await db.as("root");
  peopleAdmin = await db.as("peopleAdmin");
  const { insertedId } = await root.collection("idSource").insertOne({});
  ObjectIdClass = insertedId.constructor as new () => unknown;
});

afterAll(async () => {
  await db?.drop();
});

/** A stand-in for Supabase that records calls and fails on demand. */
function fakeAuth() {
  const calls: string[] = [];
  const failing = new Set<string>();
  const auth: AuthAdmin = {
    async inviteByEmail(email) {
      calls.push(`invite ${email}`);
      if (failing.has("invite")) throw new Error("invite failed");
      return nextInvitedId ?? uuid();
    },
    async ban(userId) {
      calls.push(`ban ${userId}`);
      if (failing.has("ban")) throw new Error("ban failed");
    },
    async unban(userId) {
      calls.push(`unban ${userId}`);
      if (failing.has("unban")) throw new Error("unban failed");
      await onUnban?.(userId);
    },
    async endSessions(userId) {
      calls.push(`end sessions ${userId}`);
      if (failing.has("endSessions")) throw new Error("end sessions failed");
    },
  };
  return { auth, calls, failing };
}

let nextInvitedId: string | undefined;
let onUnban: ((userId: string) => Promise<void>) | undefined;
let fake: ReturnType<typeof fakeAuth>;
let service: PeopleService;

let sequence = 0;
const next = () => (++sequence).toString().padStart(4, "0");
const uuid = () => `00000000-0000-4000-8000-${next().padStart(12, "0")}`;
const tracked = () => ({ createdAt: new Date(), updatedAt: new Date(), version: 1 });

async function addPerson(change: Document = {}): Promise<Document> {
  const n = next();
  const person = {
    _id: objectId(),
    employeeNumber: `E-${n}`,
    name: { given: "Avery", family: `Quinn ${n}` },
    workEmail: `person.${n}@example.com`,
    departmentId: objectId(),
    locationId: objectId(),
    jobTitle: "Payroll specialist",
    startDate: new Date("2026-01-05"),
    employmentStatus: "active",
    managerId: null,
    ...tracked(),
    ...change,
  };
  await root.collection(collections.people).insertOne(person);
  return person;
}

async function addMember(membership: Document = {}) {
  const person = await addPerson();
  const userId = uuid();
  await insertMembership(root, {
    _id: userId,
    personId: person._id,
    role: "hr",
    permissions: ["people.manage"],
    status: "active",
    ...tracked(),
    ...membership,
  });
  return { person, userId, user: actingUser({ userId }) };
}

const membershipOf = (userId: string) =>
  root.collection<{ _id: string } & Document>(collections.memberships).findOne({ _id: userId });
const guardVersion = async () =>
  (await root
    .collection<{ _id: string; version: number }>(collections.orgGuards)
    .findOne({ _id: "activePeopleManagers" }))!.version;
/** People who can manage people: a grant, an active hr membership, and a current person. */
const activeManagers = async () => {
  const holders = await root
    .collection<{ _id: string }>(collections.permissions)
    .find({ grants: "people.manage" })
    .toArray();
  const memberships = await root
    .collection<{ _id: string } & Document>(collections.memberships)
    .find({ _id: { $in: holders.map((holder) => holder._id) }, role: "hr", status: "active" })
    .toArray();
  return root.collection(collections.people).countDocuments({
    _id: { $in: memberships.map((membership) => membership.personId) },
    employmentStatus: { $ne: "terminated" },
  });
};
const leaving = { employmentStatus: "terminated" as const, leftOn: new Date("2026-06-30") };
/** The options the terminate and return actions pass (statusChange: where a change starts and ends). */
const terminating = { statusChange: { from: ["active", "on_leave"], to: ["terminated"] } } as const;
const returning = { statusChange: { from: ["terminated"], to: ["active", "on_leave"] } } as const;

let hr: Awaited<ReturnType<typeof addMember>>;

beforeEach(async () => {
  await root.collection(collections.memberships).deleteMany({});
  nextInvitedId = undefined;
  onUnban = undefined;
  fake = fakeAuth();
  service = createPeopleService({ client: peopleAdmin.client, database: db.name, auth: fake.auth });
  hr = await addMember();
});

describe("role changes", () => {
  it("demotes an HR member without a grant, with one audit event", async () => {
    const other = await addMember({ permissions: [] });
    await expect(service.setRole(hr.user, other.userId, 1, "manager")).resolves.toEqual({
      version: 2,
    });
    expect(await membershipOf(other.userId)).toMatchObject({ role: "manager" });

    const events = await root
      .collection(collections.auditEvents)
      .find({ "target.id": other.userId, action: "membership.role" })
      .toArray();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor: { authUserId: hr.userId },
      before: { role: "hr", status: "active", version: 1 },
      after: { role: "manager", status: "active", version: 2 },
    });
  });

  // Promotion to hr comes from the command line, next to people.manage (decisions.md, Q1).
  it("refuses promotion to hr from the application, writing nothing", async () => {
    const employee = await addMember({ role: "employee", permissions: [] });
    const before = await guardVersion();
    await expect(service.setRole(hr.user, employee.userId, 1, "hr")).rejects.toMatchObject({
      code: "not_authorized",
    });
    expect(await membershipOf(employee.userId)).toMatchObject({ role: "employee", version: 1 });
    expect(
      await root
        .collection(collections.auditEvents)
        .countDocuments({ "target.id": employee.userId }),
    ).toBe(0);
    expect(await guardVersion()).toBe(before);
  });

  it("refuses an HR member changing their own membership", async () => {
    await expect(service.setRole(hr.user, hr.userId, 1, "employee")).rejects.toMatchObject({
      code: "self_change",
    });
    await expect(service.disable(hr.user, hr.userId, 1)).rejects.toMatchObject({
      code: "self_change",
    });
  });

  it.each([
    ["an operator object", { $ne: null }],
    ["an uppercase id", "8F14E45F-CEEA-4E7A-9B6C-0A1B2C3D4E5F"],
  ])("refuses %s as the account id", async (_case, id) => {
    await expect(service.setRole(hr.user, id as never, 1, "employee")).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("refuses a stale version", async () => {
    const other = await addMember({ role: "employee", permissions: [] });
    await service.setRole(hr.user, other.userId, 1, "manager");
    await expect(service.setRole(hr.user, other.userId, 1, "employee")).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("refuses an actor without people.manage", async () => {
    const plainHr = await addMember({ permissions: [] });
    const other = await addMember({ role: "employee", permissions: [] });
    await expect(service.setRole(plainHr.user, other.userId, 1, "manager")).rejects.toMatchObject({
      code: "not_authorized",
    });
  });
});

describe("the members who manage people", () => {
  it.each([
    ["demoting", (userId: string) => service.setRole(hr.user, userId, 1, "manager")],
    ["disabling", (userId: string) => service.disable(hr.user, userId, 1)],
  ])("refuse %s a grant holder until the command line revokes the grant", async (_case, change) => {
    const holder = await addMember();
    const before = await guardVersion();
    await expect(change(holder.userId)).rejects.toMatchObject({ code: "revoke_first" });
    expect(await membershipOf(holder.userId)).toMatchObject({ role: "hr", status: "active" });
    expect(await guardVersion()).toBe(before);
  });

  it("let a grant revoked by the command line stay dormant after a demotion", async () => {
    const holder = await addMember();
    await root
      .collection<{ _id: string } & Document>(collections.permissions)
      .updateOne({ _id: holder.userId }, { $set: { grants: [] } });
    await service.setRole(hr.user, holder.userId, 1, "manager");
    // The way back to hr is the command line's; the application cannot promote.
    await expect(service.setRole(hr.user, holder.userId, 2, "hr")).rejects.toMatchObject({
      code: "not_authorized",
    });
    const other = await addMember({ role: "employee", permissions: [] });
    await expect(service.setRole(holder.user, other.userId, 1, "manager")).rejects.toMatchObject({
      code: "not_authorized",
    });
  });

  // Enabling a disabled hr membership is allowed from the application: the role was given by the
  // command line and enabling does not change it (decisions.md, T8b1; fresh proof comes in T8b3).
  it("let a grant revoked by the command line stay dormant through disable and enable", async () => {
    const holder = await addMember();
    await root
      .collection<{ _id: string } & Document>(collections.permissions)
      .updateOne({ _id: holder.userId }, { $set: { grants: [] } });
    await service.disable(hr.user, holder.userId, 1);
    await service.enable(hr.user, holder.userId, 2);
    expect(await membershipOf(holder.userId)).toMatchObject({ role: "hr", status: "active" });
    const other = await addMember({ role: "employee", permissions: [] });
    await expect(service.setRole(holder.user, other.userId, 1, "manager")).rejects.toMatchObject({
      code: "not_authorized",
    });
  });

  it("offer no way to revoke a grant, which only the command line may change", () => {
    expect(Object.keys(service)).not.toContain("revokePermission");
  });
});

// Demoting, disabling or terminating a grant holder is refused until the command line revokes the
// grant, so no change in the application can end the last manager's ability to act. The forced
// races on revoking live in provisioner-races.test.ts.
describe("a grant holder leaving the organisation (Hunter T6a3 M1)", () => {
  const revoke = (userId: string) =>
    root
      .collection<{ _id: string } & Document>(collections.permissions)
      .updateOne({ _id: userId }, { $set: { grants: [] }, $inc: { version: 1 } });

  it("is refused until the grant is revoked, even with another manager left", async () => {
    const b = await addMember();
    await expect(
      service.updatePerson(b.user, String(hr.person._id), 1, leaving, terminating),
    ).rejects.toMatchObject({ code: "revoke_first" });
    await revoke(hr.userId);
    await expect(
      service.updatePerson(b.user, String(hr.person._id), 1, leaving, terminating),
    ).resolves.toEqual({ version: 2 });
  });

  it("comes back without people.manage when rehired", async () => {
    const b = await addMember();
    await revoke(hr.userId);
    await service.updatePerson(b.user, String(hr.person._id), 1, leaving, terminating);
    await service.updatePerson(
      b.user,
      String(hr.person._id),
      2,
      { employmentStatus: "active", leftOn: null, managerId: String(b.person._id) },
      returning,
    );
    await expect(
      service.updatePerson(hr.user, String(b.person._id), 1, { jobTitle: "x" }),
    ).rejects.toMatchObject({ code: "not_authorized" });
    expect(await activeManagers()).toBe(1);
  });

  it("refuses to rehire a leaver whose grant outlived them", async () => {
    const b = await addMember();
    // A grant left behind before this rule: the leaver cannot return with it.
    await root
      .collection(collections.people)
      .updateOne({ _id: hr.person._id as never }, { $set: leaving, $inc: { version: 1 } });
    await expect(
      service.updatePerson(
        b.user,
        String(hr.person._id),
        2,
        { employmentStatus: "active", leftOn: null, managerId: String(b.person._id) },
        returning,
      ),
    ).rejects.toMatchObject({ code: "revoke_first" });
  });
});

describe("invitations", () => {
  it("record the request, invite, then write the membership, the account link and their events", async () => {
    const person = await addPerson();
    const { userId } = await service.invite(hr.user, String(person._id), "employee");

    expect(fake.calls).toEqual([`invite ${person.workEmail}`]);
    expect(await membershipOf(userId)).toMatchObject({
      personId: person._id,
      role: "employee",
      status: "active",
    });
    expect(await membershipOf(userId)).not.toHaveProperty("permissions");
    const linked = await root.collection(collections.people).findOne({ _id: person._id as never });
    expect(linked).toMatchObject({ authUserId: userId, version: 2 });
    expect(
      await root
        .collection(collections.auditEvents)
        .countDocuments({ "actor.authUserId": hr.userId }),
    ).toBe(3);
  });

  it("give every audit event of one invitation, the request first, the returned request id", async () => {
    const person = await addPerson();
    const { userId, requestId } = await service.invite(hr.user, String(person._id), "employee");
    const events = await root
      .collection(collections.auditEvents)
      .find({ $or: [{ "target.id": userId }, { "target.id": person._id }] })
      .sort({ _id: 1 })
      .toArray();
    expect(events.map((event) => event.action)).toEqual([
      "membership.invite_requested",
      "membership.create",
      "person.update",
    ]);
    expect(events.map((event) => event.requestId)).toEqual([requestId, requestId, requestId]);
  });

  it("send no email for a refused request", async () => {
    const person = await addPerson();
    const plainHr = await addMember({ permissions: [] });
    await expect(
      service.invite(plainHr.user, String(person._id), "employee"),
    ).rejects.toMatchObject({
      code: "not_authorized",
    });
    const linked = await addPerson({ authUserId: uuid() });
    await expect(service.invite(hr.user, String(linked._id), "employee")).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(fake.calls).toEqual([]);
  });

  it("write nothing when the invitation itself fails", async () => {
    const person = await addPerson();
    fake.failing.add("invite");
    await expect(service.invite(hr.user, String(person._id), "employee")).rejects.toThrow();
    expect(
      await root.collection(collections.people).findOne({ _id: person._id as never }),
    ).not.toHaveProperty("authUserId");
  });

  it("fail closed when the membership cannot be written: no membership, no account link", async () => {
    const person = await addPerson();
    const taken = await addMember({ role: "employee", permissions: [] });
    nextInvitedId = taken.userId; // the membership insert now collides and the transaction fails

    await expect(service.invite(hr.user, String(person._id), "employee")).rejects.toMatchObject({
      code: "account_pending",
    });
    expect(fake.calls).toHaveLength(1);
    expect(await membershipOf(taken.userId)).toMatchObject({ personId: taken.person._id });
    expect(
      await root.collection(collections.people).findOne({ _id: person._id as never }),
    ).not.toHaveProperty("authUserId");
  });
});

describe("disabling and enabling", () => {
  it("disables the membership, then bans the account", async () => {
    const other = await addMember({ role: "employee", permissions: [] });
    await expect(service.disable(hr.user, other.userId, 1)).resolves.toMatchObject({
      version: 2,
    });
    expect(await membershipOf(other.userId)).toMatchObject({ status: "disabled" });
    expect(fake.calls).toEqual([`ban ${other.userId}`, `end sessions ${other.userId}`]);
  });

  it("keeps the membership disabled when the ban fails, and finishes on a second try", async () => {
    const other = await addMember({ role: "employee", permissions: [] });
    fake.failing.add("ban");
    await expect(service.disable(hr.user, other.userId, 1)).rejects.toMatchObject({
      code: "ban_pending",
    });
    expect(await membershipOf(other.userId)).toMatchObject({ status: "disabled", version: 2 });

    fake.failing.delete("ban");
    await expect(service.disable(hr.user, other.userId, 2)).resolves.toMatchObject({
      version: 2,
    });
    expect(fake.calls).toEqual([
      `ban ${other.userId}`,
      `end sessions ${other.userId}`,
      `ban ${other.userId}`,
      `end sessions ${other.userId}`,
    ]);
  });

  it("lifts the ban, then re-activates the membership", async () => {
    const other = await addMember({ role: "employee", permissions: [], status: "disabled" });
    await expect(service.enable(hr.user, other.userId, 1)).resolves.toMatchObject({
      version: 2,
    });
    expect(fake.calls).toEqual([`unban ${other.userId}`]);
    expect(await membershipOf(other.userId)).toMatchObject({ status: "active" });
  });

  it("changes nothing when the ban cannot be lifted", async () => {
    const other = await addMember({ role: "employee", permissions: [], status: "disabled" });
    fake.failing.add("unban");
    await expect(service.enable(hr.user, other.userId, 1)).rejects.toMatchObject({
      code: "auth_failed",
    });
    expect(await membershipOf(other.userId)).toMatchObject({ status: "disabled", version: 1 });
  });

  it("leaves the account disabled when the membership change fails after the unban", async () => {
    const other = await addMember({ role: "employee", permissions: [], status: "disabled" });
    // Someone changes the membership while the unban is in flight, so the write that follows
    // conflicts: the account is unbanned but its membership is still disabled.
    onUnban = async () => {
      await root
        .collection<{ _id: string } & Document>(collections.memberships)
        .updateOne({ _id: other.userId }, { $inc: { version: 1 } });
    };
    await expect(service.enable(hr.user, other.userId, 1)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(fake.calls).toEqual([`unban ${other.userId}`]);
    expect(await membershipOf(other.userId)).toMatchObject({ status: "disabled" });
  });
});

describe("the connection (Hunter M4)", () => {
  it("refuses to run over the application user's connection", async () => {
    const app = await db.as("app");
    expect(() =>
      createPeopleService({ client: app.client, database: db.name, auth: fake.auth }),
    ).toThrow(/people admin user/);
  });
});

describe("attempt 2 fixes", () => {
  it("refuses a second invitation before sending it (Hunter M2)", async () => {
    const person = await addPerson();
    await service.invite(hr.user, String(person._id), "employee");
    await expect(service.invite(hr.user, String(person._id), "employee")).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(fake.calls).toHaveLength(1);
  });

  it("refuses an invitation for a person who already has a membership but no account link", async () => {
    const person = await addPerson();
    await insertMembership(root, {
      _id: uuid(),
      personId: person._id,
      role: "employee",
      permissions: [],
      status: "active",
      ...tracked(),
    });
    await expect(service.invite(hr.user, String(person._id), "employee")).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(fake.calls).toEqual([]);
  });

  it.each([["has left", { employmentStatus: "terminated", leftOn: new Date("2026-06-30") }]])(
    "refuses to enable a membership whose person %s, without unbanning (Hunter M1)",
    async (_case, change) => {
      const other = await addMember({ role: "employee", permissions: [], status: "disabled" });
      await root
        .collection(collections.people)
        .updateOne({ _id: other.person._id as never }, { $set: change });
      await expect(service.enable(hr.user, other.userId, 1)).rejects.toMatchObject({
        code: "invalid_input",
      });
      expect(fake.calls).toEqual([]);
      expect(await membershipOf(other.userId)).toMatchObject({ status: "disabled", version: 1 });
    },
  );

  it("refuses to enable a membership whose person is anonymised (Hunter M1)", async () => {
    const other = await addMember({ role: "employee", permissions: [], status: "disabled" });
    await root.collection(collections.people).updateOne(
      { _id: other.person._id as never },
      {
        $set: {
          employmentStatus: "terminated",
          leftOn: new Date("2026-06-30"),
          anonymisedAt: new Date(),
        },
        $unset: { name: "", workEmail: "" },
      },
    );
    await expect(service.enable(hr.user, other.userId, 1)).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(fake.calls).toEqual([]);
  });

  it("checks the version before lifting the ban (Hunter L4)", async () => {
    const other = await addMember({ role: "employee", permissions: [], status: "disabled" });
    await expect(service.enable(hr.user, other.userId, 7)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(fake.calls).toEqual([]);
  });

  it("names the same people admin user as the setup code (Hunter L6)", () => {
    expect(peopleAdminUser).toBe(userNames.peopleAdmin);
  });
});

describe("grants in their own collection", () => {
  it("count as no grant when the list is empty, as after a revoke", async () => {
    const revoked = await addMember();
    await root
      .collection<{ _id: string } & Document>(collections.permissions)
      .updateOne({ _id: revoked.userId }, { $set: { grants: [] } });
    const other = await addMember({ role: "employee" });
    await expect(service.setRole(revoked.user, other.userId, 1, "manager")).rejects.toMatchObject({
      code: "not_authorized",
    });
  });

  it("count only while the role is hr", async () => {
    const demoted = await addMember({ role: "manager" }); // holds the grant, but is a manager
    const other = await addMember({ role: "employee" });
    await expect(service.setRole(demoted.user, other.userId, 1, "manager")).rejects.toMatchObject({
      code: "not_authorized",
    });
  });
});

describe("a change that cannot finish in time (Hunter T6a1 L5)", () => {
  it("reports busy, and writes nothing", async () => {
    const other = await addMember({ role: "employee", permissions: [] });
    const slow = createPeopleServiceWithTestHooks(
      {
        client: (await db.connect("peopleAdmin")).client,
        database: db.name,
        auth: fake.auth,
        transactionTimeLimitMs: 150,
      },
      { beforeGuard: () => new Promise((resolve) => setTimeout(resolve, 400)) },
    );
    await expect(slow.setRole(hr.user, other.userId, 1, "manager")).rejects.toMatchObject({
      code: "busy",
    });
    expect(await membershipOf(other.userId)).toMatchObject({ role: "employee", version: 1 });
  });
});

describe("who counts as able to manage people (Hunter T6a2 M2)", () => {
  it("leaves out a grant holder whose person has left", async () => {
    await root.collection(collections.memberships).deleteMany({});
    const a = await addMember();
    const gone = await addMember();
    await root
      .collection(collections.people)
      .updateOne({ _id: gone.person._id as never }, { $set: leaving });

    // A cannot end their own employment (decisions.md, Q2), and the leaver's grant does not count
    // for anyone.
    await expect(
      service.updatePerson(a.user, String(a.person._id), 1, leaving, terminating),
    ).rejects.toMatchObject({ code: "self_change" });
    expect(await activeManagers()).toBe(1);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
