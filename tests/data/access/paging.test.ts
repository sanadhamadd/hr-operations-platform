import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import { listHistory, type AuditTarget } from "@/lib/data/access/audit";
import {
  listDirectory,
  pageAnchorComment,
  PageLinkRefused,
  ReadRefused,
  type DirectoryInclude,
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
 * Paging the directory and history past one page: every record once, in the order an unpaged
 * query under the same collation gives, with links that belong to one list only, hold no name or
 * account id, and resume from the record they ended on as it is now; each page is read in order
 * from an index.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
const v = {} as Record<"employee" | "hr", Capabilities>;
/** Departments holding exactly 200, 201 and 400 current people, and one for the rename test. */
const departments = {} as Record<"d200" | "d201" | "d400" | "renames", string>;
const departmentIds = {} as Record<keyof typeof departments, unknown>;
let personTarget: AuditTarget;
let membershipTarget: AuditTarget;
let otherTarget: AuditTarget;

// Case, accents, a combining accent, "ß" and particles, so the collation decides the order.
const families = [
  "Quinn",
  "quinn",
  "QUINN",
  "Éva",
  "Eva",
  "Ortiz",
  "Straße",
  "Strasse",
  "de la Cruz",
  "Dean",
  "Zoë",
  "Zoe",
  "Müller",
  "Muller",
  "Café",
  "Café",
  "O'Neil",
];
const givens = ["Ana", "ana", "Émile", "Emile", "Avery"];
// 17 families by 5 given names: from the 86th person on, names repeat exactly and _id decides.
const nameOf = (i: number) => ({
  family: families[i % families.length]!,
  given: givens[Math.floor(i / families.length) % givens.length]!,
});

async function addPeople(departmentId: unknown, count: number, change: Document = {}) {
  for (let i = 0; i < count; i += 1) {
    await addPerson(root, org, { departmentId, name: nameOf(i), ...change });
  }
}

/** Replaces a person with their anonymised record: no name, work email or account. */
async function anonymise(person: Document) {
  const record: Document = { ...person };
  delete record.name;
  delete record.workEmail;
  await root.collection<Document>(collections.people).replaceOne(
    { _id: person._id },
    {
      ...record,
      employmentStatus: "terminated",
      leftOn: new Date("2026-06-30"),
      anonymisedAt: new Date("2026-11-30"),
    },
  );
}

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  org = await addOrg(root);

  const employee = await addMember(root, org);
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  v.employee = await capsFor(sessionFor(employee.authUserId));
  v.hr = await capsFor(sessionFor(hr.authUserId));

  for (const [key, count] of [
    ["d200", 200],
    ["d201", 201],
    ["d400", 400],
  ] as const) {
    departmentIds[key] = org.newId();
    departments[key] = String(departmentIds[key]);
    await addPeople(departmentIds[key], count);
  }
  // d400 also holds leavers and anonymised records, which only HR's "all" list reaches.
  const d400Id = departmentIds.d400;
  await addPeople(d400Id, 12, { employmentStatus: "terminated", leftOn: new Date("2026-06-30") });
  for (let i = 0; i < 30; i += 1) {
    await anonymise(await addPerson(root, org, { departmentId: d400Id, name: nameOf(i) }));
  }

  const renamesId = org.newId();
  departmentIds.renames = renamesId;
  departments.renames = String(renamesId);
  for (const family of ["Adams", "Baker", "Clark", "Davis", "Evans", "Fox", "Green", "Hill"]) {
    await addPerson(root, org, { departmentId: renamesId, name: { given: "Ana", family } });
  }

  // History: 201 events over a person and their membership, three to a timestamp, so _id breaks
  // the ties, and events of another person that must never appear.
  const subject = await addMember(root, org);
  const other = await addPerson(root, org);
  personTarget = { type: "person", id: String(subject.person._id) };
  otherTarget = { type: "person", id: String(other._id) };
  membershipTarget = { type: "membership", id: subject.authUserId };
  const start = Date.parse("2026-01-01T09:00:00Z");
  const events: Document[] = [];
  for (let i = 0; i < 201; i += 1) {
    events.push({
      at: new Date(start + Math.floor(i / 3) * 60_000),
      actor: { kind: "cli" },
      action: i % 2 ? "membership.update" : "person.update",
      target:
        i % 2
          ? { type: "membership", id: subject.authUserId }
          : { type: "person", id: subject.person._id },
      before: null,
      after: { sequence: i },
      requestId: `req-paging-${i}`,
    });
    if (i % 10 === 0) {
      events.push({
        at: new Date(start + Math.floor(i / 3) * 60_000),
        actor: { kind: "cli" },
        action: "person.update",
        target: { type: "person", id: other._id },
        before: null,
        after: { sequence: -i },
        requestId: `req-paging-other-${i}`,
      });
    }
  }
  // Inserted out of time order, so _id order and time order disagree.
  await root.collection<Document>(collections.auditEvents).insertMany(events.reverse());
});

afterAll(async () => {
  await getDatabase().client.close();
  await db?.drop();
});

/** Every id the viewer is given, page after page, and the number of pages. */
async function everyPage(
  caps: Capabilities,
  options: { departmentId?: string; limit: number; include?: DirectoryInclude },
) {
  const ids: string[] = [];
  const sizes: number[] = [];
  let after: string | undefined;
  do {
    const page = await listDirectory(caps, { ...options, after });
    ids.push(...page.people.map((person) => person.id));
    sizes.push(page.people.length);
    after = page.next ?? undefined;
  } while (after);
  return { ids, sizes };
}

/** The same list, unpaged: named records in collation order, then anonymised ones by id. */
async function unpaged(key: keyof typeof departments, include: DirectoryInclude) {
  const people = root.collection<Document>(collections.people);
  const filter: Document = { departmentId: departmentIds[key] };
  if (include === "current") filter.employmentStatus = { $in: ["active", "on_leave"] };
  const named = await people
    .find(
      { ...filter, anonymisedAt: { $exists: false } },
      {
        sort: { "name.family": 1, "name.given": 1, _id: 1 },
        collation: directoryCollation,
        projection: { _id: 1 },
      },
    )
    .toArray();
  const nameless =
    include === "all"
      ? await people
          .find(
            { ...filter, anonymisedAt: { $exists: true } },
            { sort: { _id: 1 }, projection: { _id: 1 } },
          )
          .toArray()
      : [];
  return [...named, ...nameless].map((person) => String(person._id));
}

describe("directory paging", () => {
  it.each([
    ["d200", 200, [200]],
    ["d201", 201, [200, 1]],
    ["d400", 400, [200, 200]],
  ] as const)(
    "gives every one of %s's current people once, in collation order",
    async (key, count, sizes) => {
      const paged = await everyPage(v.employee, { departmentId: departments[key], limit: 200 });
      expect(paged.sizes).toEqual(sizes);
      expect(new Set(paged.ids).size).toBe(count);
      expect(paged.ids).toEqual(await unpaged(key, "current"));
    },
  );

  it("gives HR leavers and anonymised records under all, the anonymised ones last, across pages", async () => {
    const paged = await everyPage(v.hr, { departmentId: departments.d400, limit: 200 });
    expect(paged.ids).toHaveLength(400);

    const all = await everyPage(v.hr, {
      departmentId: departments.d400,
      limit: 200,
      include: "all",
    });
    expect(all.sizes).toEqual([200, 200, 42]);
    expect(new Set(all.ids).size).toBe(442);
    expect(all.ids).toEqual(await unpaged("d400", "all"));
  });

  it("pages across a phase boundary in the middle of a page, with small pages", async () => {
    const all = await everyPage(v.hr, { departmentId: departments.d400, limit: 7, include: "all" });
    expect(all.ids).toEqual(await unpaged("d400", "all"));
  });

  it("puts names that differ only in case or accents together, ordered by given name and id", async () => {
    const { people } = await listDirectory(v.employee, {
      departmentId: departments.d200,
      limit: 200,
    });
    const quinns = people.filter((person) => person.name?.family.toLowerCase() === "quinn");
    // Quinn, quinn and QUINN compare equal, so they sort by given name, then id, not by case.
    const givenOrder = quinns.map((person) => person.name?.given.toLowerCase());
    expect(givenOrder).toEqual([...givenOrder].sort((a, b) => a!.localeCompare(b!, "en")));
  });

  it("documents a rename between pages: the record moves to its new place", async () => {
    const departmentId = departments.renames;
    const first = await listDirectory(v.employee, { departmentId, limit: 3 });
    expect(first.people.map((person) => person.name?.family)).toEqual(["Adams", "Baker", "Clark"]);

    // Baker, already shown, becomes Zimmer; Hill, not yet shown, becomes Aaron.
    const people = root.collection<Document>(collections.people);
    const renamed = { departmentId: departmentIds.renames };
    await people.updateOne(
      { ...renamed, "name.family": "Baker" },
      { $set: { "name.family": "Zimmer" } },
    );
    await people.updateOne(
      { ...renamed, "name.family": "Hill" },
      { $set: { "name.family": "Aaron" } },
    );

    const resumed: string[] = [];
    let after = first.next ?? undefined;
    while (after) {
      const page = await listDirectory(v.employee, { departmentId, limit: 3, after });
      resumed.push(...page.people.map((person) => person.name!.family));
      after = page.next ?? undefined;
    }
    // Paging continues after "Clark": Zimmer (once Baker) is shown again at its new place, and
    // Aaron (once Hill) now sorts before the link, so these pages do not show it.
    expect(resumed).toEqual(["Davis", "Evans", "Fox", "Green", "Zimmer"]);
  });
});

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A department of its own with these families, given name "Ana", for one test to change. */
async function freshDepartment(familyNames: string[]) {
  const departmentId = org.newId();
  const people: Document[] = [];
  for (const family of familyNames) {
    people.push(await addPerson(root, org, { departmentId, name: { given: "Ana", family } }));
  }
  const byFamily = (family: string) => people.find((person) => person.name.family === family)!;
  return { departmentId: String(departmentId), raw: departmentId, byFamily };
}

describe("a page link whose record has left the list", () => {
  const people = () => root.collection<Document>(collections.people);
  const changed = { people: [], next: null, listChanged: true };

  it.each([
    ["removed", (person: Document) => people().deleteOne({ _id: person._id })],
    ["anonymised", (person: Document) => anonymise(person)],
    [
      "a leaver, under current",
      (person: Document) =>
        people().updateOne(
          { _id: person._id },
          { $set: { employmentStatus: "terminated", leftOn: new Date("2026-06-30") } },
        ),
    ],
    [
      "moved to another department",
      (person: Document) =>
        people().updateOne({ _id: person._id }, { $set: { departmentId: org.newId() } }),
    ],
  ])("gives listChanged, with no record, when it was %s", async (_case, change) => {
    const list = await freshDepartment(["Adams", "Baker", "Clark", "Davis"]);
    const first = await listDirectory(v.hr, { departmentId: list.departmentId, limit: 2 });
    await change(list.byFamily("Baker"));
    await expect(
      listDirectory(v.hr, { departmentId: list.departmentId, limit: 2, after: first.next! }),
    ).resolves.toEqual(changed);
  });

  it("gives listChanged when a phase-2 record a page ended on is gone", async () => {
    const list = await freshDepartment(["Adams"]);
    const anonymised: Document[] = [];
    for (let i = 0; i < 3; i += 1) {
      const person = await addPerson(root, org, { departmentId: list.raw });
      await anonymise(person);
      anonymised.push(person);
    }
    const options = { departmentId: list.departmentId, include: "all" as const, limit: 2 };
    const first = await listDirectory(v.hr, options);
    const anchor = first.people.at(-1)!;
    expect(anchor.anonymisedAt).toBeInstanceOf(Date);
    expect(JSON.parse(Buffer.from(first.next!, "base64url").toString()).phase).toBe(2);
    await people().deleteOne({
      _id: anonymised.find((person) => String(person._id) === anchor.id)!._id,
    });
    await expect(listDirectory(v.hr, { ...options, after: first.next! })).resolves.toEqual(changed);
  });

  it("continues from a renamed record's new place, without repeating it", async () => {
    const list = await freshDepartment(["Adams", "Baker", "Clark", "Davis", "Evans"]);
    const first = await listDirectory(v.hr, { departmentId: list.departmentId, limit: 2 });
    // Baker, where the page ended, becomes Cooper: the next page starts after Cooper.
    await people().updateOne(
      { _id: list.byFamily("Baker")._id },
      { $set: { "name.family": "Cooper" } },
    );
    const next = await listDirectory(v.hr, {
      departmentId: list.departmentId,
      limit: 10,
      after: first.next!,
    });
    expect(next.listChanged).toBeUndefined();
    expect(next.people.map((person) => person.name?.family)).toEqual(["Davis", "Evans"]);
  });

  it("keeps the two outcomes apart: a changed list resolves, an invalid link is refused", async () => {
    const list = await freshDepartment(["Adams", "Baker", "Clark"]);
    const first = await listDirectory(v.hr, { departmentId: list.departmentId, limit: 1 });
    await people().deleteOne({ _id: list.byFamily("Adams")._id });
    const after = first.next!;
    const result = await listDirectory(v.hr, { departmentId: list.departmentId, after });
    expect(result.listChanged).toBe(true);

    const refused = await listDirectory(v.hr, {
      departmentId: list.departmentId,
      after: encode({ phase: 1, family: "A", given: "B", id: "0".repeat(24) }),
    }).catch((error) => error);
    expect(refused).toBeInstanceOf(PageLinkRefused);
  });
});

describe("directory page links", () => {
  async function linkFor(caps: Capabilities, options: Parameters<typeof listDirectory>[1]) {
    const { next } = await listDirectory(caps, { limit: 2, ...options });
    expect(next).not.toBeNull();
    return next!;
  }

  it("belong to one department filter: refused with another, or with none, and the reverse", async () => {
    const department = await linkFor(v.employee, { departmentId: departments.d200 });
    const everyone = await linkFor(v.employee, {});
    const cases: Parameters<typeof listDirectory>[1][] = [
      { after: department },
      { after: department, departmentId: departments.d201 },
      { after: everyone, departmentId: departments.d200 },
    ];
    for (const options of cases) {
      await expect(listDirectory(v.employee, options)).rejects.toBeInstanceOf(PageLinkRefused);
    }
    // The same links work on their own list.
    await expect(
      listDirectory(v.employee, { after: department, departmentId: departments.d200 }),
    ).resolves.toMatchObject({ people: expect.any(Array) });
    await expect(listDirectory(v.employee, { after: everyone })).resolves.toMatchObject({
      people: expect.any(Array),
    });
  });

  it("belong to one include option: refused under the other, in both directions", async () => {
    const all = await linkFor(v.hr, { include: "all" });
    const current = await linkFor(v.hr, { include: "current" });
    await expect(listDirectory(v.hr, { after: all })).rejects.toBeInstanceOf(PageLinkRefused);
    await expect(listDirectory(v.hr, { after: current, include: "all" })).rejects.toBeInstanceOf(
      PageLinkRefused,
    );
  });

  const id = "0123456789abcdef01234567";
  it.each([
    ["not base64url", "%%%"],
    ["not JSON", Buffer.from("{").toString("base64url")],
    ["an array", encode([1])],
    ["an empty object", encode({})],
    [
      "a phase 2 link under current",
      encode({ phase: 2, id, departmentId: null, include: "current" }),
    ],
    ["an extra field", encode({ phase: 1, id, departmentId: null, include: "current", v: 1 })],
    [
      "an older link with sort values",
      encode({ phase: 1, family: "A", given: "B", id, departmentId: null, include: "current" }),
    ],
    [
      "a malformed id",
      encode({ phase: 1, id: { $gt: "" }, departmentId: null, include: "current" }),
    ],
    ["a phase 3", encode({ phase: 3, id, departmentId: null, include: "all" })],
    ["a history link", encode({ id })],
    ["an overlong value", "A".repeat(2000)],
    ["a non-string", 42],
  ])("refuses %s", async (_case, after) => {
    const error = await listDirectory(v.employee, { after: after as never }).catch((e) => e);
    expect(error).toBeInstanceOf(PageLinkRefused);
    // Still a refusal, so nothing treats it as data, but distinct, so a page can start again.
    expect(error).toBeInstanceOf(ReadRefused);
    expect(error.name).toBe("PageLinkRefused");
  });

  it("checks permissions before the link: a non-HR all is ReadRefused, not a link problem", async () => {
    const error = await listDirectory(v.employee, { include: "all", after: "%%%" }).catch((e) => e);
    expect(error).toBeInstanceOf(ReadRefused);
    expect(error).not.toBeInstanceOf(PageLinkRefused);
  });

  it("carries the phase, the id and the list only: no name or other field", async () => {
    // 140 at a time over d400's 442 records: the third link ends in the anonymised phase.
    const links: string[] = [await linkFor(v.hr, { departmentId: departments.d200 })];
    let after: string | undefined;
    do {
      const page = await listDirectory(v.hr, {
        departmentId: departments.d400,
        include: "all",
        limit: 140,
        after,
      });
      after = page.next ?? undefined;
      if (after) links.push(after);
    } while (after);
    const phases = links.map((link) => JSON.parse(Buffer.from(link, "base64url").toString()).phase);
    expect(phases).toContain(1);
    expect(phases).toContain(2);
    for (const link of links) {
      const decoded = Buffer.from(link, "base64url").toString();
      expect(Object.keys(JSON.parse(decoded)).sort()).toEqual([
        "departmentId",
        "id",
        "include",
        "phase",
      ]);
      for (const family of families) expect(decoded).not.toContain(family);
    }
  });
});

describe("history paging", () => {
  async function everyEvent(targets: AuditTarget[], limit: number) {
    const ids: string[] = [];
    let before: string | undefined;
    do {
      const page = await listHistory(v.hr, targets, { limit, before });
      ids.push(...page.events.map((event) => event.id));
      before = page.next ?? undefined;
    } while (before);
    return ids;
  }

  async function unpagedHistory(targets: AuditTarget[]) {
    const events = await root
      .collection<Document>(collections.auditEvents)
      .find({}, { sort: { at: -1, _id: -1 } })
      .toArray();
    const keys = new Set(targets.map((target) => `${target.type}:${target.id}`));
    return events
      .filter((event) => keys.has(`${event.target.type}:${String(event.target.id)}`))
      .map((event) => String(event._id));
  }

  it.each([200, 50, 7])(
    "gives a person's and their membership's 201 events once each, in one ordering, %s at a time",
    async (limit) => {
      const ids = await everyEvent([personTarget, membershipTarget], limit);
      expect(ids).toHaveLength(201);
      expect(new Set(ids).size).toBe(201);
      expect(ids).toEqual(await unpagedHistory([personTarget, membershipTarget]));
    },
  );

  it("pages one target alone", async () => {
    const ids = await everyEvent([membershipTarget], 30);
    expect(ids).toHaveLength(100);
    expect(ids).toEqual(await unpagedHistory([membershipTarget]));
  });

  it("holds the last event's id only: no target and no account id", async () => {
    const link = (await listHistory(v.hr, [personTarget, membershipTarget], { limit: 5 })).next!;
    const decoded = Buffer.from(link, "base64url").toString();
    expect(Object.keys(JSON.parse(decoded))).toEqual(["id"]);
    expect(decoded).not.toContain(membershipTarget.id);
    expect(decoded).not.toContain(personTarget.id);
  });

  it.each([
    ["not base64url", "%%%"],
    ["an older link with targets", encode({ at: 1, id: "0".repeat(24), targets: [] })],
    ["an extra field", encode({ id: "0".repeat(24), at: 1 })],
    ["a malformed id", encode({ id: { $gt: "" } })],
  ])("refuses %s", async (_case, before) => {
    await expect(listHistory(v.hr, [personTarget], { before })).rejects.toBeInstanceOf(
      PageLinkRefused,
    );
  });

  it("gives listChanged, with no event, for another person's event id", async () => {
    const foreign = (await listHistory(v.hr, [otherTarget], { limit: 2 })).next!;
    const page = await listHistory(v.hr, [personTarget, membershipTarget], { before: foreign });
    expect(page).toEqual({ events: [], next: null, listChanged: true });
  });

  it("gives listChanged when the event a page ended on is gone", async () => {
    const subject = await addPerson(root, org);
    const target: AuditTarget = { type: "person", id: String(subject._id) };
    const auditEvents = root.collection<Document>(collections.auditEvents);
    const inserted = await auditEvents.insertMany(
      [1, 2, 3, 4, 5].map((i) => ({
        at: new Date(Date.parse("2026-02-01T09:00:00Z") + i * 60_000),
        actor: { kind: "cli" },
        action: "person.update",
        target: { type: "person", id: subject._id },
        before: null,
        after: { sequence: i },
        requestId: `req-anchor-${i}`,
      })),
    );
    const first = await listHistory(v.hr, [target], { limit: 2 });
    const anchorId = Object.values(inserted.insertedIds).find(
      (id) => String(id) === first.events.at(-1)!.id,
    );
    await auditEvents.deleteOne({ _id: anchorId });
    expect(await listHistory(v.hr, [target], { before: first.next! })).toEqual({
      events: [],
      next: null,
      listChanged: true,
    });
  });

  it("refuses a non-HR viewer before reading the link", async () => {
    const error = await listHistory(v.employee, [personTarget], { before: "%%%" }).catch((e) => e);
    expect(error).toBeInstanceOf(ReadRefused);
    expect(error).not.toBeInstanceOf(PageLinkRefused);
  });
});

/*
 * Each read runs as the application user; the profiler, switched on by root for this database
 * only, records the plan the server chose for exactly that query, so these checks see the access
 * layer's own queries rather than copies of them.
 */
describe("every page is read in order from an index, first and resumed", () => {
  async function plansOf(collection: string, read: () => Promise<unknown>) {
    // A fresh profile for each read, so only its own queries are looked at.
    await root.command({ profile: 0 });
    await root
      .collection("system.profile")
      .drop()
      .catch(() => undefined);
    await root.command({ profile: 2 });
    try {
      await read();
    } finally {
      await root.command({ profile: 0 });
    }
    return root
      .collection<Document>("system.profile")
      .find({ ns: `${db.name}.${collection}`, op: "query" })
      .toArray();
  }

  async function expectIndexed(
    collection: string,
    index: RegExp,
    read: () => Promise<unknown>,
  ): Promise<void> {
    const all = await plansOf(collection, read);
    // The resume read of one record by _id is checked on its own: it uses an index, never a scan.
    const anchors = all.filter((plan) => plan.command?.comment === pageAnchorComment);
    for (const anchor of anchors) {
      expect(anchor.planSummary).toMatch(/IDHACK|IXSCAN/);
      expect(anchor.planSummary).not.toMatch(/COLLSCAN/);
    }
    const plans = all.filter((plan) => plan.command?.comment !== pageAnchorComment);
    expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) {
      expect(plan.planSummary).toMatch(index);
      expect(plan.planSummary).not.toMatch(/COLLSCAN/);
      expect(plan.hasSortStage ?? false).toBe(false);
    }
  }

  const nameSort = /IXSCAN \{ name\.family: 1, name\.given: 1, _id: 1 \}/;
  const departmentSort = /IXSCAN \{ departmentId: 1, name\.family: 1, name\.given: 1, _id: 1 \}/;

  it("reads the whole directory through name_sort", async () => {
    const first = await listDirectory(v.employee, { limit: 50 });
    await expectIndexed(collections.people, nameSort, () =>
      listDirectory(v.employee, { limit: 50 }),
    );
    await expectIndexed(collections.people, nameSort, () =>
      listDirectory(v.employee, { limit: 50, after: first.next! }),
    );
  });

  it("reads one department through departmentId_name_sort", async () => {
    const departmentId = departments.d400;
    const first = await listDirectory(v.employee, { departmentId, limit: 50 });
    await expectIndexed(collections.people, departmentSort, () =>
      listDirectory(v.employee, { departmentId, limit: 50 }),
    );
    await expectIndexed(collections.people, departmentSort, () =>
      listDirectory(v.employee, { departmentId, limit: 50, after: first.next! }),
    );
  });

  it("reads the anonymised phase from the null-name range of the same index", async () => {
    const departmentId = departments.d400;
    const pages = await everyPage(v.hr, { departmentId, limit: 200, include: "all" });
    expect(pages.sizes).toEqual([200, 200, 42]);
    // The third page starts in phase 1 and moves into phase 2.
    const second = await listDirectory(v.hr, {
      departmentId,
      include: "all",
      limit: 200,
      after: (await listDirectory(v.hr, { departmentId, include: "all", limit: 200 })).next!,
    });
    await expectIndexed(collections.people, departmentSort, () =>
      listDirectory(v.hr, { departmentId, include: "all", limit: 200, after: second.next! }),
    );
    const plans = await plansOf(collections.people, () =>
      listDirectory(v.hr, { departmentId, include: "all", limit: 200, after: second.next! }),
    );
    // Phase 2 examines only the anonymised records' index keys, not the department's.
    expect(Math.max(...plans.map((plan) => Number(plan.keysExamined)))).toBeLessThan(60);
  });

  it("reads two-target history by merging two index scans, first page and resumed", async () => {
    const targets = [personTarget, membershipTarget];
    const first = await listHistory(v.hr, targets, { limit: 20 });
    const merged = /IXSCAN \{ target\.type: 1, target\.id: 1, at: -1, _id: -1 \}/;
    await expectIndexed(collections.auditEvents, merged, () =>
      listHistory(v.hr, targets, { limit: 20 }),
    );
    await expectIndexed(collections.auditEvents, merged, () =>
      listHistory(v.hr, targets, { limit: 20, before: first.next! }),
    );
    await expectIndexed(collections.auditEvents, merged, () =>
      listHistory(v.hr, [personTarget], { limit: 20, before: undefined }),
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
