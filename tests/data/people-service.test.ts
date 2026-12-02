import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  actingUser,
  createPeopleService,
  type PeopleService,
} from "@/lib/data/internal/privileged/people-service";

import { createTestDatabase, insertMembership, type TestDatabase } from "./support";

// The account operations module is server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

let db: TestDatabase;
let root: Db;
let service: PeopleService;
let ObjectIdClass: new () => unknown;
const objectId = () => new ObjectIdClass() as never;

beforeAll(async () => {
  db = await createTestDatabase(import.meta.url);
  root = await db.as("root");
  // The service runs over the people admin user's connection, as it does in the application.
  const peopleAdmin = await db.as("peopleAdmin");
  service = createPeopleService({ client: peopleAdmin.client, database: db.name });
  const { insertedId } = await root.collection("idSource").insertOne({});
  ObjectIdClass = insertedId.constructor as new () => unknown;
});

afterAll(async () => {
  await db?.drop();
});

let sequence = 0;
const next = () => (++sequence).toString().padStart(4, "0");
const uuid = () => `00000000-0000-4000-8000-${next().padStart(12, "0")}`;
const tracked = () => ({ createdAt: new Date(), updatedAt: new Date(), version: 1 });

type Org = { departmentId: unknown; otherDepartmentId: unknown; locationId: unknown };
let org: Org;

async function addPerson(change: Document = {}): Promise<Document> {
  const n = next();
  const person = {
    _id: objectId(),
    employeeNumber: `E-${n}`,
    name: { given: "Avery", family: `Quinn ${n}` },
    workEmail: `person.${n}@example.com`,
    departmentId: org.departmentId,
    locationId: org.locationId,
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

/** A leaver whose personal details were removed: no name, work email or account. */
async function addAnonymised(): Promise<Document> {
  const person = {
    _id: objectId(),
    employeeNumber: `E-${next()}`,
    departmentId: org.departmentId,
    locationId: org.locationId,
    jobTitle: "Payroll specialist",
    startDate: new Date("2026-01-05"),
    employmentStatus: "terminated",
    managerId: null,
    leftOn: new Date("2026-06-30"),
    anonymisedAt: new Date(),
    ...tracked(),
  };
  await root.collection(collections.people).insertOne(person);
  return person;
}

/** A person with a membership, returned as an acting user. */
async function addMember(membership: Document = {}) {
  const person = await addPerson();
  const authUserId = uuid();
  await insertMembership(root, {
    _id: authUserId,
    personId: person._id,
    role: "hr",
    permissions: ["people.manage"],
    status: "active",
    ...tracked(),
    ...membership,
  });
  return { person, user: actingUser({ userId: authUserId }), authUserId };
}

const personNow = (id: unknown) =>
  root.collection(collections.people).findOne({ _id: id as never });
const eventsFor = (id: unknown) =>
  root.collection(collections.auditEvents).find({ "target.id": id }).toArray();

let hr: Awaited<ReturnType<typeof addMember>>;

/** The options the terminate and return actions pass (statusChange: where a change starts and ends). */
const terminating = { statusChange: { from: ["active", "on_leave"], to: ["terminated"] } } as const;
const returning = { statusChange: { from: ["terminated"], to: ["active", "on_leave"] } } as const;

beforeEach(async () => {
  const departments = root.collection(collections.departments);
  const departmentId = objectId();
  const otherDepartmentId = objectId();
  await departments.insertMany([
    { _id: departmentId, code: `D-${next()}`, name: "Operations", parentId: null, ...tracked() },
    { _id: otherDepartmentId, code: `D-${next()}`, name: "Finance", parentId: null, ...tracked() },
  ]);
  const locationId = objectId();
  await root.collection(collections.locations).insertOne({
    _id: locationId,
    code: `L-${next()}`,
    name: "Dublin office",
    timeZone: "Europe/Dublin",
    ...tracked(),
  });
  org = { departmentId, otherDepartmentId, locationId };
  hr = await addMember();
});

describe("who may change people", () => {
  it.each([
    ["an employee", { role: "employee", permissions: [] }],
    ["a manager", { role: "manager", permissions: [] }],
    ["HR without people.manage", { permissions: [] }],
    ["a disabled HR member", { status: "disabled" }],
  ])("refuses %s, writing nothing", async (_case, membership) => {
    const { user } = await addMember(membership);
    const target = await addPerson();

    await expect(
      service.updatePerson(user, String(target._id), 1, { jobTitle: "Changed" }),
    ).rejects.toMatchObject({ code: "not_authorized" });
    expect(await personNow(target._id)).toMatchObject({
      jobTitle: "Payroll specialist",
      version: 1,
    });
    expect(await eventsFor(target._id)).toEqual([]);
  });

  it("refuses an account without a membership", async () => {
    const target = await addPerson();
    await expect(
      service.updatePerson(actingUser({ userId: uuid() }), String(target._id), 1, {
        jobTitle: "x",
      }),
    ).rejects.toMatchObject({ code: "not_authorized" });
  });

  it("lets active HR with people.manage change a person and records one audit event", async () => {
    const target = await addPerson();
    const result = await service.updatePerson(hr.user, String(target._id), 1, {
      jobTitle: "Senior payroll specialist",
      departmentId: String(org.otherDepartmentId),
    });

    expect(result).toEqual({ version: 2 });
    expect(await personNow(target._id)).toMatchObject({
      jobTitle: "Senior payroll specialist",
      departmentId: org.otherDepartmentId,
      version: 2,
    });
    const events = await eventsFor(target._id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: "person.update",
      actor: { kind: "person", personId: hr.person._id, authUserId: hr.authUserId, role: "hr" },
      before: { version: 1, departmentId: org.departmentId },
      after: {
        version: 2,
        departmentId: org.otherDepartmentId,
        changed: ["departmentId", "jobTitle"],
      },
    });
  });
});

describe("audit records", () => {
  it("never hold names or job titles, only that they changed", async () => {
    const target = await addPerson();
    await service.updatePerson(hr.user, String(target._id), 1, {
      name: { given: "Rowan", family: "Ellis" },
      jobTitle: "Benefits lead",
    });
    const [event] = await eventsFor(target._id);
    const recorded = JSON.stringify([event.before, event.after]);
    expect(recorded).not.toMatch(/Rowan|Ellis|Benefits lead|Avery|Quinn|Payroll/);
    expect(event.after.changed).toEqual(["jobTitle", "name"]);
  });

  it("take the actor from the acting user, and input naming an actor is refused", async () => {
    const target = await addPerson();
    const other = await addMember();
    await expect(
      service.updatePerson(hr.user, String(target._id), 1, {
        jobTitle: "x",
        actor: { kind: "person", personId: other.person._id },
      } as never),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await eventsFor(target._id)).toEqual([]);
  });
});

describe("references", () => {
  it.each([
    ["an unknown department", () => ({ departmentId: String(objectId()) })],
    ["an unknown location", () => ({ locationId: String(objectId()) })],
    ["an unknown manager", () => ({ managerId: String(objectId()) })],
  ])("refuses %s", async (_case, changes) => {
    const target = await addPerson();
    await expect(
      service.updatePerson(hr.user, String(target._id), 1, changes()),
    ).rejects.toMatchObject({ code: "invalid_reference" });
    expect((await personNow(target._id))?.version).toBe(1);
  });

  it("refuses a person as their own manager", async () => {
    const target = await addPerson();
    await expect(
      service.updatePerson(hr.user, String(target._id), 1, { managerId: String(target._id) }),
    ).rejects.toMatchObject({ code: "invalid_reference" });
  });

  it.each([
    [
      "a terminated",
      () => addPerson({ employmentStatus: "terminated", leftOn: new Date("2026-06-30") }),
    ],
    ["an anonymised", () => addAnonymised()],
  ])("refuses %s manager", async (_case, makeManager) => {
    const manager = await makeManager();
    const target = await addPerson();
    await expect(
      service.updatePerson(hr.user, String(target._id), 1, { managerId: String(manager._id) }),
    ).rejects.toMatchObject({ code: "invalid_reference" });
  });

  it("accepts a current manager, and touches the reporting-lines guard", async () => {
    const { person: manager } = await addMember({ role: "manager", permissions: [] });
    const target = await addPerson();
    const guards = root.collection<{ _id: string; version: number }>(collections.orgGuards);
    const before = (await guards.findOne({ _id: "reportingLines" }))!.version;

    await service.updatePerson(hr.user, String(target._id), 1, {
      managerId: String(manager._id),
    });

    expect((await personNow(target._id))?.managerId).toEqual(manager._id);
    expect((await guards.findOne({ _id: "reportingLines" }))!.version).toBe(before + 1);
  });
});

describe("changes to one's own record", () => {
  it.each([
    ["manager", () => ({ managerId: null })],
    ["department", () => ({ departmentId: String(org.otherDepartmentId) })],
  ])("refuses an HR member changing their own %s", async (_case, changes) => {
    await expect(
      service.updatePerson(hr.user, String(hr.person._id), 1, changes() as never),
    ).rejects.toMatchObject({ code: "self_change" });
  });

  it("still lets an HR member correct their own job title", async () => {
    await expect(
      service.updatePerson(hr.user, String(hr.person._id), 1, { jobTitle: "HR lead" }),
    ).resolves.toEqual({ version: 2 });
  });
});

describe("leaving dates", () => {
  it("refuses a leaving date for someone who is not terminated", async () => {
    const target = await addPerson();
    await expect(
      service.updatePerson(
        hr.user,
        String(target._id),
        1,
        { leftOn: new Date("2026-06-30") },
        terminating,
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses terminating someone without a leaving date", async () => {
    const target = await addPerson();
    await expect(
      service.updatePerson(
        hr.user,
        String(target._id),
        1,
        { employmentStatus: "terminated" },
        terminating,
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("terminates with a leaving date, and clears it when the person returns", async () => {
    const target = await addPerson();
    await service.updatePerson(
      hr.user,
      String(target._id),
      1,
      { employmentStatus: "terminated", leftOn: new Date("2026-06-30") },
      terminating,
    );
    expect((await personNow(target._id))?.leftOn).toEqual(new Date("2026-06-30"));

    // A returning person is placed again, so they need a valid manager (Hunter T3b2 M1).
    const { person: manager } = await addMember({ role: "manager", permissions: [] });
    await service.updatePerson(
      hr.user,
      String(target._id),
      2,
      { employmentStatus: "active", managerId: String(manager._id) },
      returning,
    );
    const after = await personNow(target._id);
    expect(after?.employmentStatus).toBe("active");
    expect(after).not.toHaveProperty("leftOn");
  });

  it("refuses changes to an anonymised record", async () => {
    const target = await addAnonymised();
    await expect(
      service.updatePerson(hr.user, String(target._id), 1, { jobTitle: "x" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("versions", () => {
  it("refuses a stale version without changing anything", async () => {
    const target = await addPerson();
    await service.updatePerson(hr.user, String(target._id), 1, { jobTitle: "First" });
    await expect(
      service.updatePerson(hr.user, String(target._id), 1, { jobTitle: "Second" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await personNow(target._id)).toMatchObject({ jobTitle: "First", version: 2 });
    expect(await eventsFor(target._id)).toHaveLength(1);
  });

  it("lets exactly one of two concurrent changes from the same version commit", async () => {
    const target = await addPerson();
    const results = await Promise.allSettled([
      service.updatePerson(hr.user, String(target._id), 1, { jobTitle: "From the first form" }),
      service.updatePerson(hr.user, String(target._id), 1, { jobTitle: "From the second form" }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: "conflict" });
    expect((await personNow(target._id))?.version).toBe(2);
    expect(await eventsFor(target._id)).toHaveLength(1);
  });
});

describe("hardened inputs", () => {
  it("refuses a person id that is an operator object, selecting nobody", async () => {
    const target = await addPerson();
    await expect(
      service.updatePerson(hr.user, { $ne: null } as never, 1, { jobTitle: "Changed" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await personNow(target._id)).toMatchObject({
      jobTitle: "Payroll specialist",
      version: 1,
    });
  });

  it.each([
    ["an ObjectId instead of its string", (id: unknown) => id],
    ["an uppercase id", (id: unknown) => String(id).toUpperCase()],
    ["an id with extra characters", (id: unknown) => `${String(id)}0`],
  ])("refuses %s as the person id", async (_case, shape) => {
    const target = await addPerson();
    await expect(
      service.updatePerson(hr.user, shape(target._id) as never, 1, { jobTitle: "x" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses an operator object in a reference field", async () => {
    const target = await addPerson();
    await expect(
      service.updatePerson(hr.user, String(target._id), 1, { managerId: { $ne: null } } as never),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses an acting user whose id is not an account id", async () => {
    const target = await addPerson();
    const forged = { authUserId: { $ne: null } } as never;
    await expect(
      service.updatePerson(forged, String(target._id), 1, { jobTitle: "x" }),
    ).rejects.toMatchObject({ code: "not_authorized" });
    expect(() => actingUser({ userId: "not-a-uuid" })).toThrow();
  });

  it("ignores inherited fields and refuses getters", async () => {
    const target = await addPerson();
    const inherited = Object.create({
      managerId: null,
      departmentId: String(org.otherDepartmentId),
    });
    inherited.jobTitle = "Inherited test";
    await expect(
      service.updatePerson(hr.user, String(target._id), 1, inherited),
    ).rejects.toMatchObject({ code: "invalid_input" });

    const withGetter = Object.defineProperty({}, "jobTitle", {
      get: () => "From a getter",
      enumerable: true,
    });
    await expect(
      service.updatePerson(hr.user, String(target._id), 1, withGetter),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect((await personNow(target._id))?.version).toBe(1);
  });
});

describe("leaving dates and start dates", () => {
  it("refuses a leaving date before the start date", async () => {
    const target = await addPerson();
    await expect(
      service.updatePerson(
        hr.user,
        String(target._id),
        1,
        { employmentStatus: "terminated", leftOn: new Date("2025-12-31") },
        terminating,
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses moving the start date after an existing leaving date", async () => {
    const target = await addPerson({
      employmentStatus: "terminated",
      leftOn: new Date("2026-06-30"),
    });
    await expect(
      service.updatePerson(hr.user, String(target._id), 1, { startDate: new Date("2026-07-01") }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("accepts a leaving date on the start date", async () => {
    const target = await addPerson();
    await expect(
      service.updatePerson(
        hr.user,
        String(target._id),
        1,
        { employmentStatus: "terminated", leftOn: new Date("2026-01-05") },
        terminating,
      ),
    ).resolves.toEqual({ version: 2 });
  });
});

describe("an acting HR member who has left", () => {
  it("is refused even with an active membership and people.manage", async () => {
    const leaver = await addMember();
    await root
      .collection(collections.people)
      .updateOne(
        { _id: leaver.person._id as never },
        { $set: { employmentStatus: "terminated", leftOn: new Date("2026-06-30") } },
      );
    const target = await addPerson();
    await expect(
      service.updatePerson(leaver.user, String(target._id), 1, { jobTitle: "x" }),
    ).rejects.toMatchObject({ code: "not_authorized" });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
