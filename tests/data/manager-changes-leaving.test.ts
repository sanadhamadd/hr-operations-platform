import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  actingUser,
  createPeopleService,
  createPeopleServiceWithTestHooks,
  type ConcurrencyTestHooks,
  type PeopleService,
} from "@/lib/data/internal/privileged/people-service";
import { inTransaction } from "@/lib/data/internal/privileged/transaction";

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

const auth = {
  inviteByEmail: async () => "",
  ban: async () => {},
  unban: async () => {},
  endSessions: async () => {},
};
const withHooks = async (hooks: ConcurrencyTestHooks) =>
  createPeopleServiceWithTestHooks(
    { client: (await db.connect("peopleAdmin")).client, database: db.name, auth },
    hooks,
  );

let sequence = 0;
const next = () => (++sequence).toString().padStart(4, "0");
const uuid = () => `00000000-0000-4000-8000-${next().padStart(12, "0")}`;
const tracked = () => ({ createdAt: new Date(), updatedAt: new Date(), version: 1 });

let top: Document;

async function addMember(managerId: unknown, membership: Document = {}) {
  const n = next();
  const person = {
    _id: objectId(),
    employeeNumber: `E-${n}`,
    name: { given: "Avery", family: `Quinn ${n}` },
    workEmail: `person.${n}@example.com`,
    departmentId: objectId(),
    locationId: objectId(),
    jobTitle: "Team lead",
    startDate: new Date("2026-01-05"),
    employmentStatus: "active",
    managerId,
    ...tracked(),
  };
  await root.collection(collections.people).insertOne(person);
  const userId = uuid();
  await insertMembership(root, {
    _id: userId,
    personId: person._id,
    role: "manager",
    permissions: [],
    status: "active",
    ...tracked(),
    ...membership,
  });
  return { person, userId, user: actingUser({ userId }) };
}

const personNow = (person: Document) =>
  root.collection(collections.people).findOne({ _id: person._id as never });
const managerOf = async (person: Document) => (await personNow(person))?.managerId;
const guard = async () =>
  (await root
    .collection<{ _id: string; version: number }>(collections.orgGuards)
    .findOne({ _id: "reportingLines" }))!.version;
const currentRoots = () =>
  root.collection(collections.people).countDocuments({
    managerId: null,
    employmentStatus: { $ne: "terminated" },
    anonymisedAt: { $exists: false },
  });
const leaving = { employmentStatus: "terminated" as const, leftOn: new Date("2026-06-30") };
/** The options the terminate and return actions pass (statusChange: where a change starts and ends). */
const terminating = { statusChange: { from: ["active", "on_leave"], to: ["terminated"] } } as const;
const returning = { statusChange: { from: ["terminated"], to: ["active", "on_leave"] } } as const;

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

let hr: Awaited<ReturnType<typeof addMember>>;
let service: PeopleService;
let lead: Awaited<ReturnType<typeof addMember>>;
let reports: Awaited<ReturnType<typeof addMember>>[];
let successor: Awaited<ReturnType<typeof addMember>>;

beforeEach(async () => {
  await root.collection(collections.people).deleteMany({});
  await root.collection(collections.memberships).deleteMany({});
  top = (await addMember(null)).person;
  hr = await addMember(top._id, { role: "hr", permissions: ["people.manage"] });
  lead = await addMember(top._id);
  reports = [
    await addMember(lead.person._id, { role: "employee" }),
    await addMember(lead.person._id, { role: "employee" }),
  ];
  successor = await addMember(top._id);
  service = createPeopleService({ client: peopleAdmin.client, database: db.name, auth });
});

describe("a manager with reports who leaves", () => {
  const changes = {
    terminated: (options = {}) =>
      service.updatePerson(hr.user, String(lead.person._id), 1, leaving, {
        ...terminating,
        ...options,
      }),
    disabled: (options = {}) => service.disable(hr.user, lead.userId, 1, options),
    demoted: (options = {}) => service.setRole(hr.user, lead.userId, 1, "employee", options),
  };

  it.each(Object.keys(changes))("is refused when %s without a new manager", async (how) => {
    await expect(changes[how as keyof typeof changes]()).rejects.toMatchObject({
      code: "reports_need_manager",
    });
    for (const report of reports) expect(await managerOf(report.person)).toEqual(lead.person._id);
  });

  it.each(Object.keys(changes))("hands the reports over when %s", async (how) => {
    const before = await guard();
    await changes[how as keyof typeof changes]({ reassignTo: String(successor.person._id) });
    for (const report of reports) {
      expect(await managerOf(report.person)).toEqual(successor.person._id);
    }
    expect(await guard()).toBe(before + 1);
    const moves = await root
      .collection(collections.auditEvents)
      .find({ "target.id": { $in: reports.map((report) => report.person._id) } })
      .toArray();
    expect(moves).toHaveLength(2);
    expect(new Set(moves.map((event) => event.requestId)).size).toBe(1);
  });

  it("can hand over to one of its own reports, who takes its place", async () => {
    const [first, second] = reports;
    // Only someone who can manage may take the leaver's place.
    await root
      .collection<{ _id: string } & Document>(collections.memberships)
      .updateOne({ _id: first.userId }, { $set: { role: "manager" } });
    await changes.terminated({ reassignTo: String(first.person._id) });
    expect(await managerOf(first.person)).toEqual(top._id);
    expect(await managerOf(second.person)).toEqual(first.person._id);
  });

  it.each([
    ["the leaver", async () => String(lead.person._id)],
    [
      "someone below a report",
      async () => String((await addMember(reports[0].person._id)).person._id),
    ],
    [
      "an employee",
      async () => String((await addMember(top._id, { role: "employee" })).person._id),
    ],
  ])("refuses handing over to %s", async (_case, target) => {
    const reassignTo = await target();
    await expect(changes.terminated({ reassignTo })).rejects.toMatchObject({
      code: "invalid_reference",
    });
    expect((await personNow(lead.person))?.employmentStatus).toBe("active");
  });
});

describe("a manager without reports", () => {
  it("leaves freely, and the reporting-lines guard is still touched", async () => {
    const before = await guard();
    await service.updatePerson(hr.user, String(successor.person._id), 1, leaving, terminating);
    expect((await personNow(successor.person))?.employmentStatus).toBe("terminated");
    expect(await guard()).toBe(before + 1);
  });
});

// The root changes hands only through transferRoot, then leaves as anyone else does (Hunter T8b v2
// L5, B's T8b1 note 1).
describe("the root leaving (Hunter M1)", () => {
  it.each([
    ["without someone to hand the root to", {}],
    ["even with someone named for its reports", { reassignTo: "successor" }],
  ])("is refused %s", async (_case, extra) => {
    const options =
      "reassignTo" in extra
        ? { ...terminating, reassignTo: String(successor.person._id) }
        : terminating;
    await expect(
      service.updatePerson(hr.user, String(top._id), 1, leaving, options),
    ).rejects.toMatchObject({ code: "root_change" });
    expect(await managerOf(successor.person)).toEqual(top._id);
    expect(await currentRoots()).toBe(1);
  });

  it("hands the root over with transferRoot, then leaves, keeping exactly one", async () => {
    await service.transferRoot(hr.user, String(successor.person._id), {
      currentRoot: 1,
      newRoot: 1,
    });
    await service.updatePerson(hr.user, String(top._id), 2, leaving, {
      ...terminating,
      reassignTo: String(successor.person._id),
    });
    expect(await managerOf(successor.person)).toBeNull();
    expect(await managerOf(lead.person)).toEqual(successor.person._id);
    expect(await currentRoots()).toBe(1);
  });
});

describe("a manager leaving while a report is placed under them", () => {
  it("lets exactly one commit, so nobody reports to a leaver", async () => {
    const newcomer = await addMember(top._id, { role: "employee" });
    const t1Ready = latch("T1 to touch the guard");
    const t2Read = latch("T2 to read");
    const t1Committed = latch("T1 to commit");
    let t2Attempts = 0;

    const first = await withHooks({
      afterGuard: async () => {
        t1Ready.open();
        await t2Read.wait();
      },
    });
    const second = await withHooks({
      attempt: () => void (t2Attempts += 1),
      beforeGuard: async () => {
        if (t2Attempts > 1) return;
        await t1Ready.wait();
        t2Read.open();
        await t1Committed.wait();
      },
    });

    const [one, two] = await Promise.allSettled([
      first
        .updatePerson(hr.user, String(successor.person._id), 1, leaving, terminating)
        .finally(() => t1Committed.open()),
      second.updatePerson(hr.user, String(newcomer.person._id), 1, {
        managerId: String(successor.person._id),
      }),
    ]);

    expect(one.status).toBe("fulfilled");
    expect(t2Attempts).toBe(2);
    expect((two as PromiseRejectedResult).reason).toMatchObject({ code: "invalid_reference" });
    expect(await managerOf(newcomer.person)).toEqual(top._id);
  });
});

describe("two people becoming the root at once (Hunter M2)", () => {
  async function withoutRoot() {
    await root
      .collection(collections.people)
      .updateOne({ _id: top._id as never }, { $set: { managerId: lead.person._id } });
  }

  it("with the guard: exactly one becomes the root", async () => {
    await withoutRoot();
    const t1Ready = latch("T1 to touch the guard");
    const t2Read = latch("T2 to read");
    const t1Committed = latch("T1 to commit");
    let t2Attempts = 0;
    const first = await withHooks({
      afterGuard: async () => {
        t1Ready.open();
        await t2Read.wait();
      },
    });
    const second = await withHooks({
      attempt: () => void (t2Attempts += 1),
      beforeGuard: async () => {
        if (t2Attempts > 1) return;
        await t1Ready.wait();
        t2Read.open();
        await t1Committed.wait();
      },
    });

    const results = await Promise.allSettled([
      first
        .updatePerson(hr.user, String(successor.person._id), 1, { managerId: null })
        .finally(() => t1Committed.open()),
      second.updatePerson(hr.user, String(reports[0].person._id), 1, { managerId: null }),
    ]);

    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(t2Attempts).toBe(2);
    expect(await currentRoots()).toBe(1);
  });

  it("without the guard (control): both become roots", async () => {
    await withoutRoot();
    const t1Ready = latch("T1 to count");
    const t2Read = latch("T2 to count");
    const t1Committed = latch("T1 to commit");

    const becomeRoot = (personId: unknown, pause: () => Promise<void>) =>
      inTransaction(peopleAdmin.client, db.name, async (tx) => {
        const roots = await tx.people.countDocuments({
          _id: { $ne: personId },
          managerId: null,
          employmentStatus: { $ne: "terminated" },
        });
        if (roots > 0) throw new Error("a root exists");
        await pause();
        await tx.people.updateOne(
          { _id: personId },
          { $set: { managerId: null }, $inc: { version: 1 } },
        );
      });

    let t2Paused = false;
    const results = await Promise.allSettled([
      becomeRoot(successor.person._id, async () => {
        t1Ready.open();
        await t2Read.wait();
      }).finally(() => t1Committed.open()),
      becomeRoot(reports[0].person._id, async () => {
        if (t2Paused) return;
        t2Paused = true;
        await t1Ready.wait();
        t2Read.open();
        await t1Committed.wait();
      }),
    ]);

    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await currentRoots()).toBe(2);
  });
});

describe("a terminated person returning (Hunter T3b2 M1)", () => {
  async function terminate(person: Document, change: Document = {}) {
    await root
      .collection(collections.people)
      .updateOne(
        { _id: person._id as never },
        { $set: { employmentStatus: "terminated", leftOn: new Date("2026-06-30"), ...change } },
      );
  }
  const rehire = (person: Document, changes: Document = {}) =>
    service.updatePerson(
      hr.user,
      String(person._id),
      1,
      { employmentStatus: "active", ...changes },
      returning,
    );

  it("is refused without a manager while the organisation has a root", async () => {
    await terminate(successor.person, { managerId: null });
    await expect(rehire(successor.person)).rejects.toMatchObject({ code: "invalid_reference" });
    expect(await currentRoots()).toBe(1);
  });

  it("is refused when their old manager is no longer a valid manager", async () => {
    await terminate(reports[0].person);
    await terminate(lead.person);
    await expect(rehire(reports[0].person)).rejects.toMatchObject({ code: "invalid_reference" });
  });

  it("is refused when their old manager now reports to them", async () => {
    await terminate(lead.person);
    // A state the service never writes itself: the old manager placed below the leaver.
    await root
      .collection(collections.people)
      .updateOne({ _id: successor.person._id as never }, { $set: { managerId: lead.person._id } });
    await root
      .collection(collections.people)
      .updateOne({ _id: lead.person._id as never }, { $set: { managerId: successor.person._id } });
    await expect(rehire(lead.person)).rejects.toMatchObject({ code: "invalid_reference" });
  });

  it("returns under a valid manager and touches the reporting-lines guard", async () => {
    await terminate(successor.person);
    const before = await guard();
    await expect(rehire(successor.person)).resolves.toEqual({ version: 2 });
    expect(await personNow(successor.person)).not.toHaveProperty("leftOn");
    expect(await guard()).toBe(before + 1);
  });
});

describe("one request id per operation (A's note)", () => {
  it("gives a disable's membership event and its report moves the same request id", async () => {
    await service.disable(hr.user, lead.userId, 1, { reassignTo: String(successor.person._id) });
    const events = await root
      .collection(collections.auditEvents)
      .find({
        $or: [
          { "target.id": lead.userId },
          { "target.id": { $in: reports.map((report) => report.person._id) } },
        ],
      })
      .toArray();
    expect(events).toHaveLength(3);
    expect(new Set(events.map((event) => event.requestId)).size).toBe(1);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
