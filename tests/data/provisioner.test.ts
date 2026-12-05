import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { applyMigrations, migrations } from "@/lib/data/internal/migrations";
import {
  createProvisioner,
  provisionerUser,
  type PersonInput,
  type Provisioner,
} from "@/lib/data/internal/provisioner/provisioner";
import { userNames } from "@/lib/data/internal/setup";

import { createTestDatabase, insertMembership, type TestDatabase } from "./support";

// The account operations module is server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

let db: TestDatabase;
let root: Db;
let provisioning: Db;
let provisioner: Provisioner;
let ObjectIdClass: new () => unknown;
const objectId = () => new ObjectIdClass() as never;

let department: never;
let location: never;
let sequence = 0;
const next = () => (++sequence).toString().padStart(4, "0");
const uuid = () => `00000000-0000-4000-8000-${next().padStart(12, "0")}`;
const tracked = () => ({ createdAt: new Date(), updatedAt: new Date(), version: 1 });

beforeAll(async () => {
  db = await createTestDatabase(import.meta.url);
  root = await db.as("root");
  provisioning = await db.as("provisioner");
  const { insertedId } = await root.collection("idSource").insertOne({});
  ObjectIdClass = insertedId.constructor as new () => unknown;
  department = objectId();
  location = objectId();
  await root
    .collection(collections.departments)
    .insertOne({ _id: department, code: "OPS", name: "Operations", parentId: null, ...tracked() });
  await root
    .collection(collections.locations)
    .insertOne({ _id: location, code: "HQ", name: "Head office", timeZone: "UTC", ...tracked() });
});

afterAll(async () => {
  await db?.drop();
});

beforeEach(async () => {
  for (const name of [
    collections.people,
    collections.memberships,
    collections.permissions,
    collections.auditEvents,
  ]) {
    await root.collection(name).deleteMany({});
  }
  provisioner = createProvisioner({ client: provisioning.client, database: db.name });
});

const personInput = (change: Partial<PersonInput> = {}): PersonInput => {
  const n = next();
  return {
    employeeNumber: `E-${n}`,
    workEmail: `person.${n}@example.com`,
    name: { given: "Avery", family: `Quinn ${n}` },
    jobTitle: "Payroll specialist",
    departmentId: String(department),
    locationId: String(location),
    startDate: new Date("2026-01-05"),
    managerId: null,
    ...change,
  };
};

async function addPerson(change: Document = {}): Promise<Document> {
  const n = next();
  const person = {
    _id: objectId(),
    employeeNumber: `E-${n}`,
    name: { given: "Avery", family: `Quinn ${n}` },
    workEmail: `person.${n}@example.com`,
    departmentId: department,
    locationId: location,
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

/** A person with a membership; an hr member gets people.manage unless `grant` is false. */
async function addMember(role = "hr", options: { grant?: boolean; person?: Document } = {}) {
  const person = await addPerson(options.person);
  const userId = uuid();
  await insertMembership(root, {
    _id: userId,
    personId: person._id,
    role,
    status: "active",
    ...(role === "hr" && options.grant !== false ? { permissions: ["people.manage"] } : {}),
    ...tracked(),
  });
  return { person, userId };
}

const peopleOf = () => root.collection<Document>(collections.people);
const membershipOf = (userId: string) =>
  root.collection<{ _id: string } & Document>(collections.memberships).findOne({ _id: userId });
const grantsOf = async (userId: string) =>
  (
    await root
      .collection<{ _id: string } & Document>(collections.permissions)
      .findOne({ _id: userId })
  )?.grants;
const events = () => root.collection(collections.auditEvents).find({}).sort({ _id: 1 }).toArray();
const guardVersion = async (name: string) =>
  (await root.collection<{ _id: string; version: number }>(collections.orgGuards).findOne({
    _id: name,
  }))!.version;

describe("the provisioner connection", () => {
  it("names the same user as the setup code", () => {
    expect(provisionerUser).toBe(userNames.provisioner);
  });

  it("refuses any other database user", async () => {
    const peopleAdmin = await db.as("peopleAdmin");
    expect(() => createProvisioner({ client: peopleAdmin.client, database: db.name })).toThrow(
      "The provisioner must connect as the provisioner user of its database.",
    );
  });
});

describe("ensure-person", () => {
  it("creates the first person as the root, audited as the command line", async () => {
    const lines = await guardVersion("reportingLines");
    const input = personInput();
    const { personId, created } = await provisioner.ensurePerson(input);

    expect(created).toBe(true);
    const person = await peopleOf().findOne({ employeeNumber: input.employeeNumber });
    expect(String(person!._id)).toBe(personId);
    expect(person).toMatchObject({ employmentStatus: "active", managerId: null, version: 1 });
    expect(await guardVersion("reportingLines")).toBe(lines + 1);
    const [event] = await events();
    expect(event).toMatchObject({
      actor: { kind: "cli" },
      action: "person.create",
      target: { type: "person", id: person!._id },
      before: null,
    });
    // No name, email or title in the history.
    expect(JSON.stringify(event)).not.toMatch(/Avery|example\.com|Payroll/);
  });

  it("leaves an existing person unchanged, and refuses the number under another email", async () => {
    const input = personInput();
    const first = await provisioner.ensurePerson(input);
    await expect(provisioner.ensurePerson(input)).resolves.toEqual({
      personId: first.personId,
      created: false,
    });
    await expect(
      provisioner.ensurePerson({ ...input, workEmail: "someone.else@example.com" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await peopleOf().countDocuments()).toBe(1);
  });

  it("refuses a second root, a manager without a manager's membership and unknown references", async () => {
    await provisioner.ensurePerson(personInput());
    await expect(provisioner.ensurePerson(personInput())).rejects.toMatchObject({
      code: "invalid_reference",
    });
    const employee = await addMember("employee");
    await expect(
      provisioner.ensurePerson(personInput({ managerId: String(employee.person._id) })),
    ).rejects.toMatchObject({ code: "invalid_reference" });
    const manager = await addMember("manager");
    await expect(
      provisioner.ensurePerson(
        personInput({ managerId: String(manager.person._id), departmentId: String(objectId()) }),
      ),
    ).rejects.toMatchObject({ code: "invalid_reference" });
    await expect(
      provisioner.ensurePerson(personInput({ managerId: String(manager.person._id) })),
    ).resolves.toMatchObject({ created: true });
  });

  it.each([
    ["a real-looking email", { workEmail: "someone@company.test" }],
    ["an unknown field", { authUserId: "00000000-0000-4000-8000-000000000001" }],
    ["an operator object as an id", { departmentId: { $ne: null } }],
    ["a start date that is not a date", { startDate: "2026-01-05" }],
  ])("refuses %s before touching the database", async (_case, change) => {
    await expect(
      provisioner.ensurePerson({ ...personInput(), ...(change as object) } as PersonInput),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await events()).toEqual([]);
  });
});

describe("membership", () => {
  it("creates a membership and links the account, with the events of one request", async () => {
    const person = await addPerson();
    const userId = uuid();
    await expect(
      provisioner.setMembership(userId, { personId: String(person._id), role: "hr" }),
    ).resolves.toEqual({
      version: 1,
      created: true,
      changed: true,
      enrolmentCode: expect.stringMatching(/^[0-9a-f]{32}$/),
    });

    expect(await membershipOf(userId)).toMatchObject({ role: "hr", status: "active", version: 1 });
    expect((await peopleOf().findOne({ _id: person._id }))?.authUserId).toBe(userId);
    // A new hr membership holds no grant: only grant gives one.
    expect(await grantsOf(userId)).toBeUndefined();
    const [link, create, issued] = await events();
    expect(link).toMatchObject({ action: "person.update", actor: { kind: "cli" } });
    expect(create).toMatchObject({
      action: "membership.create",
      actor: { kind: "cli" },
      target: { type: "membership", id: userId },
      after: { role: "hr", status: "active", version: 1 },
    });
    expect(issued).toMatchObject({
      action: "membership.enrolment_grant",
      after: { reason: "provision" },
    });
    expect(link.requestId).toBe(create.requestId);
    expect(issued.requestId).toBe(create.requestId);
  });

  it("refuses a person linked to another account, or one who has left", async () => {
    const linked = await addPerson({ authUserId: uuid() });
    await expect(
      provisioner.setMembership(uuid(), { personId: String(linked._id), role: "employee" }),
    ).rejects.toMatchObject({ code: "conflict" });
    const left = await addPerson({
      employmentStatus: "terminated",
      leftOn: new Date("2026-06-30"),
    });
    await expect(
      provisioner.setMembership(uuid(), { personId: String(left._id), role: "employee" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("changes a role, audited, and does nothing for an unchanged one", async () => {
    const member = await addMember("employee");
    await expect(provisioner.setMembership(member.userId, { role: "employee" })).resolves.toEqual({
      version: 1,
      created: false,
      changed: false,
    });
    await provisioner.setMembership(member.userId, { role: "manager" });
    expect(await membershipOf(member.userId)).toMatchObject({ role: "manager", version: 2 });
    expect(await events()).toEqual([
      expect.objectContaining({
        action: "membership.update",
        actor: { kind: "cli" },
        before: { role: "employee", status: "active", version: 1 },
        after: { role: "manager", status: "active", version: 2 },
      }),
    ]);
  });

  it.each([
    ["demoting", { role: "manager" as const }],
    ["disabling", { status: "disabled" as const }],
  ])("refuses %s a grant holder until the grant is revoked", async (_case, change) => {
    await addMember();
    const holder = await addMember();
    await expect(provisioner.setMembership(holder.userId, change)).rejects.toMatchObject({
      code: "revoke_first",
    });
    await provisioner.revoke(holder.userId);
    await expect(provisioner.setMembership(holder.userId, change)).resolves.toMatchObject({
      changed: true,
    });
  });

  describe("for a manager with direct reports (Engineer A's note 1)", () => {
    async function team() {
      const boss = await addMember("manager");
      const lead = await addMember("manager", { person: { managerId: boss.person._id } });
      const report = await addPerson({ managerId: lead.person._id });
      return { boss, lead, report };
    }

    it.each([
      ["disabling", { status: "disabled" as const }],
      ["demoting to employee", { role: "employee" as const }],
    ])("refuses %s without a new manager for the reports", async (_case, change) => {
      const { lead } = await team();
      await expect(provisioner.setMembership(lead.userId, change)).rejects.toMatchObject({
        code: "reports_need_manager",
      });
      expect(await membershipOf(lead.userId)).toMatchObject({ status: "active", role: "manager" });
      expect(await events()).toEqual([]);
    });

    it("moves the reports in the same transaction, audited as the command line", async () => {
      const { boss, lead, report } = await team();
      const lines = await guardVersion("reportingLines");
      await provisioner.setMembership(lead.userId, {
        status: "disabled",
        reassignTo: String(boss.person._id),
      });
      expect((await peopleOf().findOne({ _id: report._id }))?.managerId).toEqual(boss.person._id);
      expect(await guardVersion("reportingLines")).toBe(lines + 1);
      const [membership, move] = await events();
      expect(membership.action).toBe("membership.update");
      expect(move).toMatchObject({
        action: "person.update",
        actor: { kind: "cli" },
        target: { type: "person", id: report._id },
      });
      expect(move.requestId).toBe(membership.requestId);
    });
  });
});

describe("grant (Engineer C's note: an active hr membership and a current person)", () => {
  it("grants people.manage, audited against the membership, touching the guard", async () => {
    const member = await addMember("hr", { grant: false });
    const managers = await guardVersion("activePeopleManagers");
    await expect(provisioner.grant(member.userId)).resolves.toEqual({ changed: true });
    expect(await grantsOf(member.userId)).toEqual(["people.manage"]);
    // Touched once per command, however many steps of it need the guard.
    expect(await guardVersion("activePeopleManagers")).toBe(managers + 1);
    expect(await events()).toEqual([
      expect.objectContaining({
        action: "permission.grant",
        actor: { kind: "cli" },
        target: { type: "membership", id: member.userId },
        before: { grants: [], version: null },
        after: { grants: ["people.manage"], version: 1 },
      }),
    ]);
    await expect(provisioner.grant(member.userId)).resolves.toEqual({ changed: false });
    expect(await events()).toHaveLength(1);
  });

  it("merges into an existing permissions document", async () => {
    const member = await addMember("hr", { grant: false });
    await root
      .collection<Document>(collections.permissions)
      .insertOne({ _id: member.userId as never, grants: [], updatedAt: new Date(), version: 3 });
    await provisioner.grant(member.userId);
    expect(
      await root
        .collection<Document>(collections.permissions)
        .findOne({ _id: member.userId as never }),
    ).toMatchObject({ grants: ["people.manage"], version: 4 });
  });

  it.each([
    ["a manager", { role: "manager" }, {}],
    ["a disabled hr member", { status: "disabled" }, {}],
    [
      "an hr member who has left",
      {},
      { employmentStatus: "terminated", leftOn: new Date("2026-06-30") },
    ],
  ])("refuses %s", async (_case, membership, person) => {
    const subject = await addPerson(person);
    const userId = uuid();
    await root.collection(collections.memberships).insertOne({
      _id: userId as never,
      personId: subject._id,
      role: "hr",
      status: "active",
      ...tracked(),
      ...membership,
    });
    await expect(provisioner.grant(userId)).rejects.toMatchObject({ code: "invalid_input" });
    expect(await grantsOf(userId)).toBeUndefined();
  });

  it("refuses an account without a membership", async () => {
    await expect(provisioner.grant(uuid())).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("revoke", () => {
  it("empties the grant while another member can still manage people", async () => {
    await addMember();
    const holder = await addMember();
    await expect(provisioner.revoke(holder.userId)).resolves.toEqual({ changed: true });
    expect(await grantsOf(holder.userId)).toEqual([]);
    // The fixtures' own grants are audited too; only the revoke is this test's.
    expect((await events()).filter((event) => event.action === "permission.revoke")).toEqual([
      expect.objectContaining({
        action: "permission.revoke",
        actor: { kind: "cli" },
        target: { type: "membership", id: holder.userId },
        after: { grants: [], version: 2 },
      }),
    ]);
    await expect(provisioner.revoke(holder.userId)).resolves.toEqual({ changed: false });
  });

  it("refuses the last member who can manage people (Hunter T6a2 M3)", async () => {
    const holder = await addMember();
    // A grant holder who has left does not count as another manager.
    await addMember("hr", {
      person: { employmentStatus: "terminated", leftOn: new Date("2026-06-30") },
    });
    await expect(provisioner.revoke(holder.userId)).rejects.toMatchObject({
      code: "last_people_manager",
    });
    expect(await grantsOf(holder.userId)).toEqual(["people.manage"]);
    expect((await events()).filter((event) => event.action === "permission.revoke")).toEqual([]);
  });
});

describe("move-permissions (Hunter T6a2 M3, Engineer C's note, Engineer A's note 2)", () => {
  it("is refused before migration 4 has created the permissions collection", async () => {
    const early = await createTestDatabase(import.meta.url, {
      tag: "early",
      migrations: migrations.filter((migration) => migration.id < 4),
    });
    try {
      const client = (await early.as("provisioner")).client;
      const before = createProvisioner({ client, database: early.name });
      await expect(before.movePermissions()).rejects.toThrow(/data:setup/);
      await expect(before.grant(uuid())).rejects.toThrow(/data:setup/);
      // Nothing created the collection unvalidated.
      const names = await (
        await early.as("root")
      )
        .listCollections({}, { nameOnly: true })
        .toArray();
      expect(names.map((entry) => entry.name)).not.toContain(collections.permissions);
    } finally {
      await early.drop();
    }
  });

  it("moves grants that count, drops the others, and lets migration 4 finish", async () => {
    const legacy = await createTestDatabase(import.meta.url, {
      tag: "legacy",
      migrations: migrations.filter((migration) => migration.id < 4),
    });
    try {
      const legacyRoot = await legacy.as("root");
      const person = async (change: Document = {}) => {
        const doc = {
          _id: objectId(),
          employeeNumber: `E-${next()}`,
          name: { given: "Avery", family: "Quinn" },
          workEmail: `legacy.${next()}@example.com`,
          departmentId: objectId(),
          locationId: objectId(),
          jobTitle: "Payroll specialist",
          startDate: new Date("2026-01-05"),
          employmentStatus: "active",
          managerId: null,
          ...tracked(),
          ...change,
        };
        await legacyRoot.collection(collections.people).insertOne(doc);
        return doc._id;
      };
      const legacyMember = async (status: string, personChange: Document = {}) => {
        const _id = uuid();
        await legacyRoot.collection(collections.memberships).insertOne({
          _id: _id as never,
          personId: await person(personChange),
          role: "hr",
          permissions: ["people.manage"],
          status,
          ...tracked(),
        });
        return _id;
      };
      const kept = await legacyMember("active");
      const disabled = await legacyMember("disabled");
      const left = await legacyMember("active", {
        employmentStatus: "terminated",
        leftOn: new Date("2026-06-30"),
      });

      // Migration 4 refuses, but has created permissions with its validator first.
      await expect(applyMigrations(await legacy.as("admin"), migrations)).rejects.toThrow();
      await legacyRoot
        .collection<Document>(collections.permissions)
        .insertOne({ _id: kept as never, grants: [], updatedAt: new Date(), version: 2 });

      const mover = createProvisioner({
        client: (await legacy.as("provisioner")).client,
        database: legacy.name,
      });
      const { moved, dropped: droppedIds } = await mover.movePermissions();
      expect(moved).toBe(1);
      expect(droppedIds.sort()).toEqual([disabled, left].sort());
      await expect(mover.movePermissions()).resolves.toEqual({ moved: 0, dropped: [] });

      const permissions = legacyRoot.collection<Document>(collections.permissions);
      expect(await permissions.findOne({ _id: kept as never })).toMatchObject({
        grants: ["people.manage"],
        version: 3,
      });
      expect(await permissions.countDocuments({ _id: { $in: [disabled, left] as never[] } })).toBe(
        0,
      );
      const memberships = await legacyRoot.collection(collections.memberships).find({}).toArray();
      expect(memberships.map((membership) => membership.permissions)).toEqual([[], [], []]);
      const moves = await legacyRoot
        .collection(collections.auditEvents)
        .find({ action: "permission.move" })
        .toArray();
      expect(moves).toHaveLength(3);
      expect(moves.every((event) => event.actor.kind === "cli")).toBe(true);

      // Migration 4 now finishes, and every later migration runs after it.
      await expect(applyMigrations(await legacy.as("admin"), migrations)).resolves.toEqual({
        applied: migrations.filter(({ id }) => id >= 4).map(({ id }) => id),
      });
    } finally {
      await legacy.drop();
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
