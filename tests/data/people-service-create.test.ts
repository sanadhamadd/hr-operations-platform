import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  actingUser,
  createPeopleService,
  createPeopleServiceWithTestHooks,
  type ConcurrencyTestHooks,
  type NewPersonInput,
  type PeopleService,
} from "@/lib/data/internal/privileged/people-service";
import { createProvisioner, type Provisioner } from "@/lib/data/internal/provisioner/provisioner";

import { createTestDatabase, insertMembership, type TestDatabase } from "./support";

// The account operations module is server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

/*
 * Creating people from the application, and the rules on status changes (T8b1): a manager is
 * required and checked after both guards are touched (Hunter T8b M1), status changes only through
 * the status actions with the statuses they start from (H1), and the root changes hands through
 * transferRoot before it can leave (Hunter T8b v2 L5).
 */

let db: TestDatabase;
let root: Db;
let service: PeopleService;
let provisioner: Provisioner;
let ObjectIdClass: new () => unknown;
const objectId = () => new ObjectIdClass() as never;

const auth = {
  inviteByEmail: async () => "",
  ban: async () => {},
  unban: async () => {},
  endSessions: async () => {},
};

beforeAll(async () => {
  db = await createTestDatabase(import.meta.url);
  root = await db.as("root");
  service = createPeopleService({
    client: (await db.as("peopleAdmin")).client,
    database: db.name,
    auth,
  });
  provisioner = createProvisioner({
    client: (await db.as("provisioner")).client,
    database: db.name,
  });
  const { insertedId } = await root.collection("idSource").insertOne({});
  ObjectIdClass = insertedId.constructor as new () => unknown;
});

afterAll(async () => {
  await db?.drop();
});

const withHooks = async (hooks: ConcurrencyTestHooks) =>
  createPeopleServiceWithTestHooks(
    { client: (await db.connect("peopleAdmin")).client, database: db.name, auth },
    hooks,
  );

let sequence = 0;
const next = () => (++sequence).toString().padStart(4, "0");
const uuid = () => `00000000-0000-4000-8000-${next().padStart(12, "0")}`;
const tracked = () => ({ createdAt: new Date(), updatedAt: new Date(), version: 1 });

let departmentId: unknown;
let locationId: unknown;

async function addPerson(change: Document = {}): Promise<Document> {
  const n = next();
  const person = {
    _id: objectId(),
    employeeNumber: `E-${n}`,
    name: { given: "Avery", family: `Quinn ${n}` },
    workEmail: `person.${n}@example.com`,
    departmentId,
    locationId,
    jobTitle: "Team lead",
    startDate: new Date("2026-01-05"),
    employmentStatus: "active",
    managerId: null,
    ...tracked(),
    ...change,
  };
  await root.collection(collections.people).insertOne(person);
  return person;
}

async function addMember(person: Document, membership: Document = {}) {
  const record = await addPerson(person);
  const userId = uuid();
  await insertMembership(root, {
    _id: userId,
    personId: record._id,
    role: "manager",
    permissions: [],
    status: "active",
    ...tracked(),
    ...membership,
  });
  return { person: record, userId, user: actingUser({ userId }) };
}

/** A leaver whose personal details were removed: no name or work email. */
async function addAnonymised(managerId: unknown): Promise<Document> {
  const person = {
    _id: objectId(),
    employeeNumber: `E-${next()}`,
    departmentId,
    locationId,
    jobTitle: "Team lead",
    startDate: new Date("2026-01-05"),
    employmentStatus: "terminated",
    leftOn: new Date("2026-06-30"),
    anonymisedAt: new Date(),
    managerId,
    ...tracked(),
  };
  await people().insertOne(person);
  return person;
}

const people = () => root.collection<Document>(collections.people);
const personNow = (person: Document) => people().findOne({ _id: person._id as never });
const eventsFor = (id: unknown) =>
  root.collection(collections.auditEvents).find({ "target.id": id }).toArray();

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

/** The options the terminate, return and leave actions pass. */
const terminating = { statusChange: { from: ["active", "on_leave"], to: ["terminated"] } } as const;
const settingLeave = { statusChange: { from: ["active"], to: ["on_leave"] } } as const;
const returning = { statusChange: { from: ["terminated"], to: ["active", "on_leave"] } } as const;
const leaving = { employmentStatus: "terminated" as const, leftOn: new Date("2026-06-30") };

let top: Awaited<ReturnType<typeof addMember>>;
let hr: Awaited<ReturnType<typeof addMember>>;
let lead: Awaited<ReturnType<typeof addMember>>;

beforeEach(async () => {
  for (const name of [collections.people, collections.memberships, collections.permissions]) {
    await root.collection(name).deleteMany({});
  }
  departmentId = objectId();
  locationId = objectId();
  await root.collection(collections.departments).insertOne({
    _id: departmentId as never,
    code: `D-${next()}`,
    name: "Operations",
    parentId: null,
    ...tracked(),
  });
  await root.collection(collections.locations).insertOne({
    _id: locationId as never,
    code: `L-${next()}`,
    name: "Dublin office",
    timeZone: "Europe/Dublin",
    ...tracked(),
  });
  // One root (top), an HR member who manages people, and a team lead, both under top.
  top = await addMember({ managerId: null });
  hr = await addMember(
    { managerId: top.person._id },
    { role: "hr", permissions: ["people.manage"] },
  );
  lead = await addMember({ managerId: top.person._id });
});

const newPerson = (manager: Document, change: Partial<NewPersonInput> = {}): NewPersonInput => {
  const n = next();
  return {
    employeeNumber: `NEW-${n}`,
    workEmail: `new.${n}@example.com`,
    name: { given: "Rowan", family: `Ellis ${n}` },
    jobTitle: "Payroll specialist",
    departmentId: String(departmentId),
    locationId: String(locationId),
    startDate: new Date("2026-02-02"),
    managerId: String(manager._id),
    ...change,
  };
};

describe("createPerson", () => {
  it("creates an active person under a current manager, with one person.create event", async () => {
    const input = newPerson(lead.person, {
      name: { given: "Rowan", family: "Ellis", preferred: "Ro" },
    });
    const created = await service.createPerson(hr.user, input, { requestId: "request-1" });
    expect(created).toEqual({ personId: expect.any(String), version: 1, requestId: "request-1" });

    const stored = await people().findOne({ employeeNumber: input.employeeNumber });
    expect(String(stored?._id)).toBe(created.personId);
    expect(stored).toMatchObject({
      workEmail: input.workEmail,
      name: { given: "Rowan", family: "Ellis", preferred: "Ro" },
      jobTitle: "Payroll specialist",
      startDate: input.startDate,
      employmentStatus: "active",
      version: 1,
    });
    expect(String(stored?.managerId)).toBe(String(lead.person._id));

    const events = await eventsFor(stored!._id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: "person.create",
      actor: { kind: "person", authUserId: hr.userId },
      requestId: "request-1",
    });
  });

  it("creates a person on leave", async () => {
    const input = newPerson(lead.person, { employmentStatus: "on_leave" });
    await service.createPerson(hr.user, input);
    expect(await people().findOne({ employeeNumber: input.employeeNumber })).toMatchObject({
      employmentStatus: "on_leave",
    });
  });

  it("writes the same person.create event shape as the command line (B's T8b1 note 6)", async () => {
    const shape = (event: Document) => ({
      keys: Object.keys(event).sort(),
      action: event.action,
      target: event.target.type,
      before: event.before,
      after: Object.keys(event.after).sort(),
    });
    const expected = {
      keys: ["_id", "action", "actor", "after", "at", "before", "requestId", "target"],
      action: "person.create",
      target: "person",
      before: null,
      after: [
        "departmentId",
        "employmentStatus",
        "locationId",
        "managerId",
        "startDate",
        "version",
      ],
    };

    const app = await service.createPerson(hr.user, newPerson(lead.person));
    const cli = await provisioner.ensurePerson(newPerson(lead.person));
    const [appEvent] = await eventsFor(objectIdOf(app.personId));
    const [cliEvent] = await eventsFor(objectIdOf(cli.personId));
    expect(shape(appEvent!)).toEqual(expected);
    expect(shape(cliEvent!)).toEqual(expected);
    expect(appEvent!.actor).toMatchObject({ kind: "person" });
    expect(cliEvent!.actor).toEqual({ kind: "cli" });
  });

  it("refuses a null manager, while the command line places the first root and refuses a second", async () => {
    await expect(
      service.createPerson(hr.user, { ...newPerson(lead.person), managerId: null as never }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    await people().deleteMany({});
    const first = await provisioner.ensurePerson({ ...newPerson(lead.person), managerId: null });
    expect(first.created).toBe(true);
    await expect(
      provisioner.ensurePerson({ ...newPerson(lead.person), managerId: null }),
    ).rejects.toMatchObject({ code: "invalid_reference" });
  });

  it.each([
    ["an unknown department", async () => ({ departmentId: String(objectId()) })],
    ["an unknown location", async () => ({ locationId: String(objectId()) })],
    ["a manager who does not exist", async () => ({ managerId: String(objectId()) })],
    [
      "a terminated manager",
      async () => ({
        managerId: String((await addMember({ managerId: top.person._id, ...leaving })).person._id),
      }),
    ],
    [
      "an anonymised manager",
      async () => ({ managerId: String((await addAnonymised(top.person._id))._id) }),
    ],
    [
      "a manager whose membership is disabled",
      async () => ({
        managerId: String(
          (await addMember({ managerId: top.person._id }, { status: "disabled" })).person._id,
        ),
      }),
    ],
    [
      "a person with an employee membership as manager",
      async () => ({
        managerId: String(
          (await addMember({ managerId: top.person._id }, { role: "employee" })).person._id,
        ),
      }),
    ],
  ])("refuses %s, writing nothing", async (_case, change) => {
    const input = newPerson(lead.person, await change());
    await expect(service.createPerson(hr.user, input)).rejects.toMatchObject({
      code: "invalid_reference",
    });
    expect(await people().findOne({ employeeNumber: input.employeeNumber })).toBeNull();
  });

  it("refuses a duplicate employee number or work email as conflict, naming only the field", async () => {
    const taken = newPerson(lead.person);
    await service.createPerson(hr.user, taken);
    for (const [field, change] of [
      ["employeeNumber", { employeeNumber: taken.employeeNumber }],
      ["workEmail", { workEmail: taken.workEmail }],
    ] as const) {
      const error = await service.createPerson(hr.user, newPerson(lead.person, change)).then(
        () => new Error("resolved") as Error & { code?: string },
        (e: unknown) => e as Error & { code: string },
      );
      expect(error).toMatchObject({ code: "conflict" });
      expect(error.message).toContain(field);
      expect(error.message).not.toContain(String(Object.values(change)[0]));
    }
    expect(await people().countDocuments({ employeeNumber: taken.employeeNumber })).toBe(1);
  });

  it("lets exactly one of two concurrent creates with one employee number succeed", async () => {
    const input = newPerson(lead.person);
    const results = await Promise.allSettled([
      service.createPerson(hr.user, input),
      service.createPerson(hr.user, { ...input, workEmail: `other.${next()}@example.com` }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const [refused] = results.filter((result) => result.status === "rejected");
    expect((refused as PromiseRejectedResult).reason).toMatchObject({ code: "conflict" });
    expect(await people().countDocuments({ employeeNumber: input.employeeNumber })).toBe(1);
  });

  it.each([
    ["HR without people.manage", { managerId: null }, { role: "hr", permissions: [] }],
    [
      "a disabled HR member",
      { managerId: null },
      { role: "hr", permissions: ["people.manage"], status: "disabled" },
    ],
    [
      "an HR member who has left",
      { managerId: null, ...leaving },
      { role: "hr", permissions: ["people.manage"] },
    ],
    ["a manager", { managerId: null }, { role: "manager" }],
  ])("refuses %s, with no write and no event", async (_case, person, membership) => {
    const actor = await addMember(person, membership);
    const input = newPerson(lead.person);
    const before = await root.collection(collections.auditEvents).countDocuments();
    await expect(service.createPerson(actor.user, input)).rejects.toMatchObject({
      code: "not_authorized",
    });
    expect(await people().findOne({ employeeNumber: input.employeeNumber })).toBeNull();
    expect(await root.collection(collections.auditEvents).countDocuments()).toBe(before);
  });
});

/*
 * Hunter T8b M1 and B's T8b1 note 3: a create that read its manager as current must not commit
 * after that manager stopped being one. The create pauses after its snapshot is taken; the other
 * change commits; the create's guard touch then conflicts, and its retry sees the manager as they
 * are now.
 */
describe("creating under a manager who stops being one at the same time", () => {
  it.each([
    [
      "terminated, with the reports reassigned",
      async () => {
        await addPerson({ managerId: lead.person._id });
        await service.updatePerson(hr.user, String(lead.person._id), 1, leaving, {
          ...terminating,
          reassignTo: String(top.person._id),
        });
      },
    ],
    ["disabled", () => service.disable(hr.user, lead.userId, 1)],
    ["demoted to employee", () => service.setRole(hr.user, lead.userId, 1, "employee")],
  ])("is retried and refused when the manager is %s", async (_case, change) => {
    const createRead = latch("the create to read");
    const changed = latch("the other change to commit");
    let attempts = 0;
    const creator = await withHooks({
      attempt: () => void (attempts += 1),
      beforeGuard: async () => {
        if (attempts > 1) return;
        createRead.open();
        await changed.wait();
      },
    });

    const input = newPerson(lead.person);
    const create = creator.createPerson(hr.user, input);
    await createRead.wait();
    await change();
    changed.open();

    await expect(create).rejects.toMatchObject({ code: "invalid_reference" });
    expect(attempts).toBe(2);
    expect(await people().findOne({ employeeNumber: input.employeeNumber })).toBeNull();
  });
});

describe("status changes (Hunter T8b H1)", () => {
  it("refuses a status in a change made without statusChange, writing nothing", async () => {
    const person = await addPerson({ managerId: lead.person._id });
    await expect(
      service.updatePerson(hr.user, String(person._id), 1, { jobTitle: "x", ...leaving }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await personNow(person)).toMatchObject({ employmentStatus: "active", version: 1 });
  });

  it("refuses a change whose person is not in a status it starts from", async () => {
    const person = await addPerson({ managerId: lead.person._id, employmentStatus: "on_leave" });
    await expect(
      service.updatePerson(hr.user, String(person._id), 1, leaving, {
        statusChange: { from: ["active"], to: ["terminated"] },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    // A return built for a leaver does not apply to someone on leave either.
    await expect(
      service.updatePerson(
        hr.user,
        String(person._id),
        1,
        { employmentStatus: "active" },
        returning,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await personNow(person)).toMatchObject({ employmentStatus: "on_leave", version: 1 });
    expect(await eventsFor(person._id)).toHaveLength(0);
  });

  it("puts an active person on leave with the leave action's options", async () => {
    const person = await addPerson({ managerId: lead.person._id });
    await expect(
      service.updatePerson(
        hr.user,
        String(person._id),
        1,
        { employmentStatus: "on_leave" },
        settingLeave,
      ),
    ).resolves.toEqual({ version: 2 });
  });

  /*
   * Hunter T8b1 N1: each status action names the statuses it may end in, so a call made for one
   * kind never makes another, whatever its changes say. Nothing is written.
   */
  it.each([
    ["leave posting terminated", "active", leaving, () => settingLeave],
    [
      "return posting on leave for someone on leave",
      "on_leave",
      { employmentStatus: "on_leave" },
      () => returning,
    ],
    [
      "return posting on leave for someone active",
      "active",
      { employmentStatus: "on_leave" },
      () => returning,
    ],
    ["terminate posting active", "active", { employmentStatus: "active" }, () => terminating],
    ["terminate posting on leave", "active", { employmentStatus: "on_leave" }, () => terminating],
    [
      "terminate carrying a leaving date only",
      "active",
      { leftOn: new Date("2026-06-30") },
      () => terminating,
    ],
    [
      "leave posting active for someone active",
      "active",
      { employmentStatus: "active" },
      () => settingLeave,
    ],
  ] as const)("refuses %s, writing nothing", async (_case, from, changes, options) => {
    const person = await addPerson({ managerId: lead.person._id, employmentStatus: from });
    await expect(
      service.updatePerson(hr.user, String(person._id), 1, changes as never, options()),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(invalid_input|conflict)$/) });
    expect(await personNow(person)).toMatchObject({ employmentStatus: from, version: 1 });
    expect(await eventsFor(person._id)).toHaveLength(0);
  });

  it("refuses a return that posts on leave for someone who is not terminated as a conflict", async () => {
    const person = await addPerson({ managerId: lead.person._id });
    await expect(
      service.updatePerson(
        hr.user,
        String(person._id),
        1,
        { employmentStatus: "on_leave" },
        returning,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("refuses leave posting terminated by its target, not only by where it starts", async () => {
    const person = await addPerson({ managerId: lead.person._id });
    await expect(
      service.updatePerson(hr.user, String(person._id), 1, leaving, settingLeave),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses an HR member terminating their own employment (decisions.md, Q2)", async () => {
    await expect(
      service.updatePerson(hr.user, String(hr.person._id), 1, leaving, terminating),
    ).rejects.toMatchObject({ code: "self_change" });
    expect(await personNow(hr.person)).toMatchObject({ employmentStatus: "active", version: 1 });
  });
});

describe("the root (Hunter T8b v2 L5, B's T8b1 note 1)", () => {
  it.each([
    ["without a successor", {}],
    ["even with reports reassigned", { reassignTo: "lead" }],
  ])("is never terminated, %s, and nothing is written", async (_case, extra) => {
    const options = {
      ...terminating,
      ...("reassignTo" in extra ? { reassignTo: String(lead.person._id) } : {}),
    };
    const error = await service
      .updatePerson(hr.user, String(top.person._id), 1, leaving, options)
      .then(
        () => new Error("resolved") as Error & { code?: string },
        (e: unknown) => e as Error & { code: string },
      );
    expect(error).toMatchObject({ code: "root_change" });
    expect(error.message).toMatch(/transferRoot/);
    expect(await personNow(top.person)).toMatchObject({ employmentStatus: "active", version: 1 });
    expect(String((await personNow(lead.person))?.managerId)).toBe(String(top.person._id));
  });

  it("leaves after handing the root to someone else through transferRoot", async () => {
    await service.transferRoot(hr.user, String(lead.person._id), { currentRoot: 1, newRoot: 1 });
    // The old root now reports to the new one, and can leave as anyone with reports does.
    await service.updatePerson(hr.user, String(top.person._id), 2, leaving, {
      ...terminating,
      reassignTo: String(lead.person._id),
    });
    expect(await personNow(top.person)).toMatchObject({ employmentStatus: "terminated" });
    const roots = await people()
      .find({ managerId: null, employmentStatus: { $ne: "terminated" } })
      .toArray();
    expect(roots.map((person) => String(person._id))).toEqual([String(lead.person._id)]);
    expect(String((await personNow(hr.person))?.managerId)).toBe(String(lead.person._id));
  });
});

describe("returning (Hunter T8b v2 L5)", () => {
  it("refuses an anonymised record", async () => {
    const gone = await addAnonymised(null);
    await expect(
      service.updatePerson(
        hr.user,
        String(gone._id),
        1,
        { employmentStatus: "active", leftOn: null, managerId: String(lead.person._id) },
        returning,
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await personNow(gone)).toMatchObject({ employmentStatus: "terminated", version: 1 });
  });

  it("refuses a second root: a returning person without a manager while a root exists", async () => {
    const formerRoot = await addPerson({ managerId: null, ...leaving });
    await expect(
      service.updatePerson(
        hr.user,
        String(formerRoot._id),
        1,
        { employmentStatus: "active", leftOn: null },
        returning,
      ),
    ).rejects.toMatchObject({ code: "invalid_reference" });
    expect(await personNow(formerRoot)).toMatchObject({ employmentStatus: "terminated" });
  });
});

function objectIdOf(id: string): unknown {
  return new (ObjectIdClass as unknown as new (id: string) => unknown)(id);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
