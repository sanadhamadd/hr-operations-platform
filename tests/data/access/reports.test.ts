import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import {
  getPersonAccount,
  listMyTeam,
  listReports,
  pageAnchorComment,
  PageLinkRefused,
  ReadRefused,
} from "@/lib/data/access/people";
import { getDatabase } from "@/lib/data/internal/client";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { directoryCollation } from "@/lib/data/internal/migrations/0006-paging-indexes";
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

/*
 * A person's team (T8a2): paged in the directory's order, HR for anyone, a manager for their own
 * team only, and the HR-only account read.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
const v = {} as Record<
  "manager" | "otherManager" | "lonelyManager" | "hr" | "employee",
  Capabilities
>;
const ids = {} as Record<"manager" | "otherManager" | "lonelyManager" | "employee", string>;
let employeeAccount: string;
let personWithoutAccount: string;

const families = ["Quinn", "quinn", "Éva", "Eva", "de la Cruz", "Dean", "Straße", "Strasse", "Zoë"];
const givens = ["Ana", "ana", "Émile"];

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  org = await addOrg(root);

  const manager = await addMember(root, org, { role: "manager" });
  const otherManager = await addMember(root, org, { role: "manager" });
  const lonelyManager = await addMember(root, org, { role: "manager" });
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  const employee = await addMember(root, org, {}, { managerId: otherManager.person._id });
  for (const [kind, member] of Object.entries({
    manager,
    otherManager,
    lonelyManager,
    hr,
    employee,
  })) {
    v[kind as keyof typeof v] = await capsFor(sessionFor(member.authUserId));
  }
  ids.manager = String(manager.person._id);
  ids.otherManager = String(otherManager.person._id);
  ids.lonelyManager = String(lonelyManager.person._id);
  ids.employee = String(employee.person._id);
  employeeAccount = employee.authUserId;

  // 201 current reports, names repeating exactly from the 28th on, so _id breaks ties; a leaver
  // and an anonymised former report that must never be listed.
  for (let i = 0; i < 201; i += 1) {
    await addPerson(root, org, {
      managerId: manager.person._id,
      employmentStatus: i % 10 === 0 ? "on_leave" : "active",
      name: {
        family: families[i % families.length]!,
        given: givens[Math.floor(i / families.length) % givens.length]!,
      },
    });
  }
  await addPerson(root, org, {
    managerId: manager.person._id,
    employmentStatus: "terminated",
    leftOn: new Date("2026-06-30"),
  });
  const former = await addPerson(root, org, { managerId: manager.person._id });
  const record: Document = { ...former };
  delete record.name;
  delete record.workEmail;
  await root.collection<Document>(collections.people).replaceOne(
    { _id: former._id },
    {
      ...record,
      employmentStatus: "terminated",
      leftOn: new Date("2026-06-30"),
      anonymisedAt: new Date("2026-11-30"),
    },
  );
  personWithoutAccount = String((await addPerson(root, org))._id);
});

afterAll(async () => {
  await getDatabase().client.close();
  await db?.drop();
});

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

async function everyPage(caps: Capabilities, personId: string, limit: number) {
  const people: { id: string; keys: string[] }[] = [];
  let after: string | undefined;
  do {
    const page = await listReports(caps, personId, { limit, after });
    people.push(...page.people.map((p) => ({ id: p.id, keys: Object.keys(p).sort() })));
    after = page.next ?? undefined;
  } while (after);
  return people;
}

/** The same team unpaged, under the same sort and collation. */
async function unpaged(personId: string) {
  const people = await root
    .collection<Document>(collections.people)
    .find(
      {
        employmentStatus: { $in: ["active", "on_leave"] },
        anonymisedAt: { $exists: false },
      },
      {
        sort: { "name.family": 1, "name.given": 1, _id: 1 },
        collation: directoryCollation,
        projection: { _id: 1, managerId: 1 },
      },
    )
    .toArray();
  return people
    .filter((person) => String(person.managerId) === personId)
    .map((person) => String(person._id));
}

describe("listReports", () => {
  it.each([200, 7])(
    "gives a manager every one of their 201 current reports once, %s at a time, in collation order",
    async (limit) => {
      const people = await everyPage(v.manager, ids.manager, limit);
      expect(people).toHaveLength(201);
      expect(people.map((p) => p.id)).toEqual(await unpaged(ids.manager));
      for (const person of people) {
        expect(person.keys).toEqual([
          "departmentId",
          "employmentStatus",
          "id",
          "jobTitle",
          "locationId",
          "managerId",
          "name",
          "startDate",
          "workEmail",
        ]);
      }
    },
  );

  it("gives HR the same team with the full fields", async () => {
    const people = await everyPage(v.hr, ids.manager, 200);
    expect(people.map((p) => p.id)).toEqual(await unpaged(ids.manager));
    expect(people[0]?.keys).toContain("version");
  });

  it("orders listMyTeam the same way as listReports (one order everywhere)", async () => {
    const team = await listMyTeam(v.manager);
    expect(team.map((person) => person.id)).toEqual(await unpaged(ids.manager));
  });

  it("gives a manager without reports an empty page about themself", async () => {
    expect(await listReports(v.lonelyManager, ids.lonelyManager)).toEqual({
      people: [],
      next: null,
    });
  });

  it.each([
    ["a manager about another manager", "manager", "otherManager"],
    ["a manager about a person who does not exist", "manager", "missing"],
    ["an employee about themself", "employee", "employee"],
  ] as const)(
    "refuses %s before any read, even with a malformed link",
    async (_case, viewer, about) => {
      const personId = about === "missing" ? String(org.newId()) : ids[about];
      for (const after of [undefined, "%%%"]) {
        const error = await listReports(v[viewer], personId, { after }).catch((e) => e);
        expect(error).toBeInstanceOf(ReadRefused);
        expect(error).not.toBeInstanceOf(PageLinkRefused);
      }
    },
  );

  it("refuses a link made for another person's team, in both directions, or malformed", async () => {
    const own = (await listReports(v.hr, ids.manager, { limit: 2 })).next!;
    await expect(listReports(v.hr, ids.otherManager, { after: own })).rejects.toBeInstanceOf(
      PageLinkRefused,
    );
    const other = (await listReports(v.hr, ids.otherManager, { limit: 1 })).next;
    expect(other).toBeNull(); // otherManager has one report: no second page
    const forged = encode({ personId: ids.otherManager, id: "0".repeat(24) });
    await expect(listReports(v.manager, ids.manager, { after: forged })).rejects.toBeInstanceOf(
      PageLinkRefused,
    );
    for (const after of [
      "%%%",
      encode({}),
      encode({ personId: ids.manager, tier: "full" }),
      // An older link with sort values, or any extra key, is not one this module makes now.
      encode({ personId: ids.manager, family: "A", given: "B", id: "0".repeat(24) }),
      encode({ personId: ids.manager, id: "0".repeat(24), family: "A" }),
    ]) {
      await expect(listReports(v.manager, ids.manager, { after })).rejects.toBeInstanceOf(
        PageLinkRefused,
      );
    }
  });

  it("holds whose team and the last report's id only, with no name", async () => {
    const link = (await listReports(v.hr, ids.manager, { limit: 5 })).next!;
    const decoded = Buffer.from(link, "base64url").toString();
    expect(Object.keys(JSON.parse(decoded)).sort()).toEqual(["id", "personId"]);
    for (const family of families) expect(decoded).not.toContain(family);
  });

  it("gives listChanged, with no record, for an id from another manager's team", async () => {
    // A link for this manager's own team that names someone who reports to another manager: the
    // re-read finds no such report here, so nothing about that person is read for the viewer.
    const foreign = encode({ personId: ids.manager, id: ids.employee });
    await expect(listReports(v.manager, ids.manager, { after: foreign })).resolves.toEqual({
      people: [],
      next: null,
      listChanged: true,
    });
  });

  it("gives listChanged when the report a page ended on has left the team", async () => {
    const people = root.collection<Document>(collections.people);
    const lead = await addMember(root, org, { role: "manager" });
    for (const family of ["Adams", "Baker", "Clark"]) {
      await addPerson(root, org, { managerId: lead.person._id, name: { given: "Ana", family } });
    }
    const leadId = String(lead.person._id);
    const first = await listReports(v.hr, leadId, { limit: 1 });
    await people.updateOne(
      { managerId: lead.person._id, "name.family": "Adams" },
      { $set: { managerId: org.newId() } },
    );
    await expect(listReports(v.hr, leadId, { after: first.next! })).resolves.toEqual({
      people: [],
      next: null,
      listChanged: true,
    });
  });

  it("refuses forged capabilities before anything else", async () => {
    const forged = Object.freeze({ ...v.hr }) as Capabilities;
    await expect(listReports(forged, ids.manager, { after: "%%%" })).rejects.toThrow(
      /capabilities/,
    );
  });

  it("reads first and resumed pages in order from managerId_name_sort", async () => {
    const first = await listReports(v.manager, ids.manager, { limit: 50 });
    for (const after of [undefined, first.next!]) {
      await root.command({ profile: 0 });
      await root
        .collection("system.profile")
        .drop()
        .catch(() => undefined);
      await root.command({ profile: 2 });
      try {
        await listReports(v.manager, ids.manager, { limit: 50, after });
      } finally {
        await root.command({ profile: 0 });
      }
      const all = await root
        .collection<Document>("system.profile")
        .find({ ns: `${db.name}.${collections.people}`, op: "query" })
        .toArray();
      // The resume read of one report by _id is checked on its own: it uses the _id index.
      const anchors = all.filter((plan) => plan.command?.comment === pageAnchorComment);
      expect(anchors).toHaveLength(after ? 1 : 0);
      for (const anchor of anchors) {
        expect(anchor.planSummary).toMatch(/IDHACK|IXSCAN \{ _id: 1 \}/);
      }
      const plans = all.filter((plan) => plan.command?.comment !== pageAnchorComment);
      expect(plans.length).toBeGreaterThan(0);
      for (const plan of plans) {
        expect(plan.planSummary).toMatch(
          /IXSCAN \{ managerId: 1, name\.family: 1, name\.given: 1, _id: 1 \}/,
        );
        expect(plan.hasSortStage ?? false).toBe(false);
      }
    }
  });
});

describe("getPersonAccount", () => {
  it("gives HR the account of a person's membership", async () => {
    expect(await getPersonAccount(v.hr, ids.employee)).toEqual({ accountId: employeeAccount });
  });

  it.each([
    ["a person without a membership", () => personWithoutAccount],
    ["a malformed id", () => "not-an-id"],
    ["an operator", () => ({ $ne: null }) as never],
  ])("is null for %s", async (_case, id) => {
    expect(await getPersonAccount(v.hr, id())).toBeNull();
  });

  it.each(["manager", "employee"] as const)(
    "is refused to %s, even about themself",
    async (viewer) => {
      const own = viewer === "manager" ? ids.manager : ids.employee;
      await expect(getPersonAccount(v[viewer], own)).rejects.toBeInstanceOf(ReadRefused);
    },
  );
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
