import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import {
  getMembership,
  getPerson,
  listDirectory,
  listMyTeam,
  ReadRefused,
} from "@/lib/data/access/people";
import { getDatabase } from "@/lib/data/internal/client";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";

import type { TestDatabase } from "../support";
import {
  addMember,
  addOrg,
  addPerson,
  capsFor,
  useAppDatabase,
  type Org,
  sessionFor,
} from "./fixtures";

const directory = ["departmentId", "id", "jobTitle", "locationId", "managerId", "name"];
const related = [...directory, "employmentStatus", "startDate", "workEmail"].sort();
const full = [...related, "version"].sort();
const fullLeaver = [...full, "leftOn"].sort();
const keys = (value: object | null) => (value ? Object.keys(value).sort() : null);

let db: TestDatabase;
let root: Db;
let org: Org;

/** The viewers, by kind, and the people they look at. */
const v = {} as Record<
  "employee" | "otherEmployee" | "manager" | "otherManager" | "lonelyManager" | "hr" | "peopleHr",
  Capabilities
>;
const p = {} as Record<
  "employee" | "otherEmployee" | "onLeave" | "leaver" | "anonymised" | "hrReport",
  Document
>;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  org = await addOrg(root);

  const manager = await addMember(root, org, { role: "manager" });
  const otherManager = await addMember(root, org, { role: "manager" });
  const lonelyManager = await addMember(root, org, { role: "manager" });
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  const peopleHr = await addMember(root, org, { role: "hr", permissions: ["people.manage"] });
  const employee = await addMember(root, org, {}, { managerId: manager.person._id });
  const otherEmployee = await addMember(root, org, {}, { managerId: otherManager.person._id });

  p.employee = employee.person;
  p.otherEmployee = otherEmployee.person;
  p.onLeave = await addPerson(root, org, {
    managerId: manager.person._id,
    employmentStatus: "on_leave",
  });
  p.leaver = await addPerson(root, org, {
    managerId: manager.person._id,
    employmentStatus: "terminated",
    leftOn: new Date("2026-06-30"),
  });
  p.hrReport = await addPerson(root, org, { managerId: hr.person._id });
  const anonymised = { ...(await addPerson(root, org)) };
  await root.collection<Document>(collections.people).deleteOne({ _id: anonymised._id });
  delete anonymised.name;
  delete anonymised.workEmail;
  p.anonymised = {
    ...anonymised,
    employmentStatus: "terminated",
    leftOn: new Date("2026-06-30"),
    anonymisedAt: new Date(),
  };
  await root.collection<Document>(collections.people).insertOne(p.anonymised);

  for (const [kind, member] of Object.entries({
    employee,
    otherEmployee,
    manager,
    otherManager,
    lonelyManager,
    hr,
    peopleHr,
  })) {
    v[kind as keyof typeof v] = await capsFor(sessionFor(member.authUserId));
  }
});

afterAll(async () => {
  await getDatabase().client.close();
  await db?.drop();
});

describe("getPerson", () => {
  it.each([
    ["the person themself", "employee", full],
    ["their direct manager", "manager", related],
    ["a colleague", "otherEmployee", directory],
    ["the manager of another team", "otherManager", directory],
    ["a manager without reports", "lonelyManager", directory],
    ["HR without people.manage", "hr", full],
    ["HR with people.manage", "peopleHr", full],
  ] as const)("shows %s exactly their fields", async (_label, viewer, fields) => {
    const person = await getPerson(v[viewer], String(p.employee._id));
    expect(keys(person)).toEqual(fields);
    expect(person?.name?.family).toBe(p.employee.name.family);
  });

  it.each(["employee", "manager", "otherManager", "lonelyManager"] as const)(
    "hides leavers and anonymised records from %s",
    async (viewer) => {
      expect(await getPerson(v[viewer], String(p.leaver._id))).toBeNull();
      expect(await getPerson(v[viewer], String(p.anonymised._id))).toBeNull();
    },
  );

  it("shows HR a leaver with the leaving date, and an anonymised record without personal data", async () => {
    expect(keys(await getPerson(v.hr, String(p.leaver._id)))).toEqual(fullLeaver);
    const anonymised = await getPerson(v.hr, String(p.anonymised._id));
    // The marker the pages draw the "Anonymised record" badge from (T5a2 L6).
    expect(keys(anonymised)).toEqual(
      [...fullLeaver, "anonymisedAt"].filter((key) => key !== "name" && key !== "workEmail").sort(),
    );
    expect(anonymised?.anonymisedAt).toBeInstanceOf(Date);
  });

  it.each(["not-an-id", "0".repeat(24), { $ne: null }])("finds nobody for %o", async (id) => {
    expect(await getPerson(v.peopleHr, id as never)).toBeNull();
  });
});

describe("listDirectory", () => {
  it.each(Object.keys(v) as (keyof typeof v)[])(
    "gives %s current people, with the listing fields for HR and directory fields otherwise",
    async (viewer) => {
      const { people, next } = await listDirectory(v[viewer], { limit: 200 });
      const ids = people.map((person) => person.id);

      expect(next).toBeNull();
      expect(people.length).toBeGreaterThan(5);
      const expected = v[viewer].isHr ? [...directory, "employmentStatus"].sort() : directory;
      for (const person of people) expect(keys(person)).toEqual(expected);
      expect(ids).toContain(String(p.onLeave._id));
      expect(ids).not.toContain(String(p.leaver._id));
      expect(ids).not.toContain(String(p.anonymised._id));
    },
  );

  it("gives HR leavers and anonymised records under include all, the anonymised ones last", async () => {
    const { people } = await listDirectory(v.hr, { limit: 200, include: "all" });
    const leaver = people.find((person) => person.id === String(p.leaver._id));
    expect(keys(leaver ?? null)).toEqual([...directory, "employmentStatus", "leftOn"].sort());
    expect(people.at(-1)?.id).toBe(String(p.anonymised._id));
    expect(keys(people.at(-1) ?? null)).toEqual(
      [...directory, "anonymisedAt", "employmentStatus", "leftOn"]
        .filter((key) => key !== "name")
        .sort(),
    );
  });

  it.each(["employee", "manager", "lonelyManager"] as const)(
    "refuses include all to %s",
    async (viewer) => {
      await expect(listDirectory(v[viewer], { include: "all" })).rejects.toBeInstanceOf(
        ReadRefused,
      );
    },
  );

  it("respects the limit and the department filter", async () => {
    expect((await listDirectory(v.employee, { limit: 2 })).people).toHaveLength(2);
    expect(await listDirectory(v.employee, { departmentId: String(org.newId()) })).toEqual({
      people: [],
      next: null,
    });
    expect(
      (await listDirectory(v.employee, { departmentId: String(org.departmentId) })).people.length,
    ).toBeGreaterThan(0);
  });

  it.each([0, 201, 1.5])("refuses a limit of %s", async (limit) => {
    await expect(listDirectory(v.employee, { limit })).rejects.toBeInstanceOf(ReadRefused);
  });
});

describe("listMyTeam", () => {
  it("gives a manager their current direct reports with related fields", async () => {
    const team = await listMyTeam(v.manager);
    expect(team.map((person) => person.id).sort()).toEqual(
      [String(p.employee._id), String(p.onLeave._id)].sort(),
    );
    for (const person of team) expect(keys(person)).toEqual(related);
  });

  it("gives another manager only their own team", async () => {
    expect((await listMyTeam(v.otherManager)).map((person) => person.id)).toEqual([
      String(p.otherEmployee._id),
    ]);
  });

  it("gives an HR member with reports their team with full fields", async () => {
    const team = await listMyTeam(v.hr);
    expect(team.map((person) => person.id)).toEqual([String(p.hrReport._id)]);
    expect(keys(team[0] ?? null)).toEqual(full);
  });

  it("is empty for a manager without reports", async () => {
    expect(await listMyTeam(v.lonelyManager)).toEqual([]);
  });

  it("is refused to an employee", async () => {
    await expect(listMyTeam(v.employee)).rejects.toBeInstanceOf(ReadRefused);
  });
});

describe("getMembership (B's T8b2 note 6)", () => {
  it("reads a grant holder's people.manage from permissions, by account id", async () => {
    const holder = await addMember(root, org, { role: "hr", permissions: ["people.manage"] });
    expect(await getMembership(v.hr, String(holder.person._id))).toEqual({
      accountId: holder.authUserId,
      role: "hr",
      status: "active",
      version: 1,
      holdsPeopleManage: true,
    });
  });

  it("gives a disabled membership's status and version, without a grant", async () => {
    const member = await addMember(root, org, { role: "manager", status: "disabled", version: 3 });
    expect(await getMembership(v.peopleHr, String(member.person._id))).toEqual({
      accountId: member.authUserId,
      role: "manager",
      status: "disabled",
      version: 3,
      holdsPeopleManage: false,
    });
  });

  it("returns null for a malformed id and for a person without a membership", async () => {
    expect(await getMembership(v.hr, "not-an-id")).toBeNull();
    expect(await getMembership(v.hr, String(p.onLeave._id))).toBeNull();
  });

  it("is refused to everyone but HR, before any read", async () => {
    for (const viewer of [v.employee, v.manager, v.lonelyManager]) {
      await expect(getMembership(viewer, "not-an-id")).rejects.toBeInstanceOf(ReadRefused);
    }
  });
});

describe("without resolved capabilities", () => {
  it("refuses every read", async () => {
    const forged = Object.freeze({ ...v.peopleHr }) as Capabilities;
    await expect(getPerson(forged, String(p.employee._id))).rejects.toThrow(/capabilities/);
    await expect(listDirectory(forged)).rejects.toThrow(/capabilities/);
    // Before anything else is looked at: a malformed link is not even read.
    await expect(listDirectory(forged, { after: "%%%", include: "all" })).rejects.toThrow(
      /capabilities/,
    );
    await expect(listMyTeam(forged)).rejects.toThrow(/capabilities/);
    await expect(getMembership(forged, String(p.employee._id))).rejects.toThrow(/capabilities/);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
