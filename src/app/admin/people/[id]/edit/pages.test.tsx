import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class PageLinkRefused extends Error {}
  return {
    PageLinkRefused,
    requireHrAccess: vi.fn(),
    notFound: vi.fn(() => {
      throw new Error("NOT_FOUND");
    }),
    redirect: vi.fn((to: string) => {
      throw new Error(`REDIRECT ${to}`);
    }),
    getPerson: vi.fn(),
    /** Whether the access log refuses the opening, so the person pages fail open. */
    recording: { down: false },
    listDirectory: vi.fn(),
    listDepartments: vi.fn(),
    listLocations: vi.fn(),
  };
});

vi.mock("server-only", () => ({}));
// The data layer's outage, which the real orUnavailable checks for; nothing else counts as one.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));
vi.mock("@/lib/data/internal/policy", () => outage);
vi.mock("next/navigation", () => ({ notFound: mocks.notFound, redirect: mocks.redirect }));
vi.mock("@/lib/auth/session", () => ({ requireHrAccess: mocks.requireHrAccess }));
vi.mock("@/lib/data/access/people", () => ({
  PageLinkRefused: mocks.PageLinkRefused,
  getPerson: mocks.getPerson,
  // The opening read is getPerson's, recorded; recording is stood in for by a flag.
  openPersonRecord: async (caps: unknown, id: string) => {
    const person = await mocks.getPerson(caps, id);
    return person ? { person, recordingDown: mocks.recording.down } : null;
  },
  listDirectory: mocks.listDirectory,
}));
vi.mock("@/lib/data/access/org", () => ({
  listDepartments: mocks.listDepartments,
  listLocations: mocks.listLocations,
}));
// The forms are client components tested on their own; here each renders what it was given.
vi.mock("@/components/people/forms/forms", () => {
  const form = (name: string) =>
    function MockForm(props: object) {
      return <form data-form={name}>{JSON.stringify(props)}</form>;
    };
  return {
    DetailsForm: form("details"),
    OrganisationForm: form("organisation"),
    LeaveForm: form("leave"),
    CreateForm: form("create"),
  };
});

const details = (await import("./details/page")).default as Page;
const organisation = (await import("./organisation/page")).default as Page;
const leave = (await import("./leave/page")).default as Page;
const create = (await import("../../new/page")).default as Page;

type Props = { params?: Promise<{ id: string }>; searchParams?: Promise<Record<string, unknown>> };
type Page = (props: Props) => Promise<ReactElement>;

const personId = "64b7f0c2a1b2c3d4e5f60710";
const managerId = "64b7f0c2a1b2c3d4e5f60711";
const person = {
  id: personId,
  name: { given: "Morgan", family: "Hale" },
  jobTitle: "Accountant",
  departmentId: "64b7f0c2a1b2c3d4e5f60720",
  locationId: "64b7f0c2a1b2c3d4e5f60730",
  employmentStatus: "active",
  startDate: new Date("2026-01-05"),
  managerId,
  workEmail: "morgan.hale@example.com",
  version: 3,
};
const manager = { ...person, id: managerId, name: { given: "Rowan", family: "Ellis" } };
const manages = { isHr: true, managesPeople: true };
const editPages: [string, Page][] = [
  ["details", details],
  ["organisation", organisation],
  ["leave", leave],
];

const props = (id = personId, query: Record<string, unknown> = {}): Props => ({
  params: Promise.resolve({ id }),
  searchParams: Promise.resolve(query),
});
const html = async (page: Page, given: Props) => renderToStaticMarkup(await page(given));
let records: Record<string, object>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recording.down = false;
  records = { [personId]: person, [managerId]: manager };
  mocks.requireHrAccess.mockResolvedValue({ capabilities: manages });
  mocks.getPerson.mockImplementation(async (_caps, id: string) => records[id] ?? null);
  mocks.listDirectory.mockResolvedValue({ people: [manager], next: null });
  mocks.listDepartments.mockResolvedValue([{ id: person.departmentId, name: "Payroll" }]);
  mocks.listLocations.mockResolvedValue([{ id: person.locationId, name: "Dublin" }]);
});

describe("the edit pages", () => {
  it.each([...editPages, ["new", create] as [string, Page]])(
    "%s checks HR access before reading anything",
    async (_name, page) => {
      mocks.requireHrAccess.mockRejectedValue(new Error("REDIRECT /access-denied"));
      await expect(page(props())).rejects.toThrow("REDIRECT /access-denied");
      expect(mocks.getPerson).not.toHaveBeenCalled();
      expect(mocks.listDirectory).not.toHaveBeenCalled();
    },
  );

  it.each(editPages)("%s gives notFound for a missing person", async (_name, page) => {
    await expect(page(props("64b7f0c2a1b2c3d4e5f6ffff"))).rejects.toThrow("NOT_FOUND");
  });

  it.each(editPages)(
    "%s still shows its form while access recording is down, with the notice",
    async (name, page) => {
      expect(await html(page, props())).not.toContain("Access recording is down.");
      mocks.recording.down = true;
      const out = await html(page, props());
      expect(out).toContain("Access recording is down.");
      expect(out).toContain(`data-form="${name}"`);
    },
  );

  it.each(editPages)("%s shows a form with the record's id and version", async (name, page) => {
    const out = await html(page, props());
    expect(out).toContain(`data-form="${name}"`);
    expect(out).toContain(`&quot;id&quot;:&quot;${personId}&quot;`);
    expect(out).toContain("&quot;version&quot;:3");
  });

  it.each(editPages)(
    "%s shows no form to a member who does not manage people",
    async (_n, page) => {
      mocks.requireHrAccess.mockResolvedValue({ capabilities: { isHr: true } });
      const out = await html(page, props());
      expect(out).not.toContain("<form");
      expect(out).toContain("people.manage permission");
      expect(mocks.listDepartments).not.toHaveBeenCalled();
    },
  );

  it.each(editPages)("%s shows no form for an anonymised record or a leaver", async (_n, page) => {
    records[personId] = { ...person, anonymisedAt: new Date() };
    expect(await html(page, props())).toContain("Anonymised records cannot be changed.");
    records[personId] = { ...person, employmentStatus: "terminated", leftOn: new Date() };
    const out = await html(page, props());
    expect(out).toContain("This person has left. Return them first.");
    expect(out).not.toContain("<form");
  });

  it("passes the organisation form the lists and the start date as a date value", async () => {
    const out = await html(organisation, props());
    expect(out).toContain("&quot;label&quot;:&quot;Payroll&quot;");
    expect(out).toContain("&quot;startDate&quot;:&quot;2026-01-05&quot;");
  });

  it("words the leave form from the status", async () => {
    expect(await html(leave, props())).toContain("&quot;onLeave&quot;:false");
    records[personId] = { ...person, employmentStatus: "on_leave" };
    expect(await html(leave, props())).toContain("&quot;onLeave&quot;:true");
    records[personId] = { ...person, employmentStatus: "suspended" };
    expect(await html(leave, props())).not.toContain("<form");
  });
});

describe("adding a person", () => {
  it("lists current people to choose a manager from, first", async () => {
    const out = await html(create, props(personId, {}));
    expect(mocks.listDirectory).toHaveBeenCalledWith(manages, {
      include: "current",
      after: undefined,
    });
    expect(out).toContain(`/admin/people/new?manager=${managerId}`);
    expect(out).not.toContain("<form");
  });

  it("shows the form with the chosen manager", async () => {
    const out = await html(create, props(personId, { manager: managerId }));
    expect(out).toContain('data-form="create"');
    expect(out).toContain(`&quot;managerId&quot;:&quot;${managerId}&quot;`);
    expect(out).toContain("Rowan Ellis");
  });

  it.each([
    ["malformed", "not-an-id"],
    ["unknown", "64b7f0c2a1b2c3d4e5f6ffff"],
    ["departed", "left"],
    ["anonymised", "anon"],
  ])("goes back to the first step for a %s manager", async (_case, given) => {
    records["64b7f0c2a1b2c3d4e5f6aaaa"] = {
      ...manager,
      employmentStatus: given === "left" ? "terminated" : "active",
      ...(given === "anon" ? { anonymisedAt: new Date() } : {}),
    };
    const id = given === "left" || given === "anon" ? "64b7f0c2a1b2c3d4e5f6aaaa" : given;
    const out = await html(create, props(personId, { manager: id }));
    expect(out).toContain("That manager can no longer be chosen.");
    expect(out).not.toContain("<form");
  });

  it("reads no list for a member who does not manage people", async () => {
    mocks.requireHrAccess.mockResolvedValue({ capabilities: { isHr: true } });
    const out = await html(create, props(personId, { manager: managerId }));
    expect(out).not.toContain("<form");
    expect(mocks.listDirectory).not.toHaveBeenCalled();
    expect(mocks.getPerson).not.toHaveBeenCalled();
  });

  it("starts again for a bad or changed page link", async () => {
    mocks.listDirectory.mockRejectedValueOnce(new mocks.PageLinkRefused());
    await expect(create(props(personId, { after: "x" }))).rejects.toThrow(
      "REDIRECT /admin/people/new",
    );
    mocks.listDirectory.mockResolvedValueOnce({ people: [], next: null, listChanged: true });
    await expect(create(props(personId, { after: "y" }))).rejects.toThrow(
      "REDIRECT /admin/people/new",
    );
  });
});

describe("an edit page in an outage", () => {
  type Fail = (error: Error) => void;
  const personFails: Fail = (error) => mocks.getPerson.mockRejectedValue(error);
  const cases: [string, Page, Fail][] = [
    ["details, reading the person", details, personFails],
    ["leave, reading the person", leave, personFails],
    ["organisation, reading the person", organisation, personFails],
    [
      "organisation, reading the departments",
      organisation,
      (error) => mocks.listDepartments.mockRejectedValue(error),
    ],
    [
      "organisation, reading the locations",
      organisation,
      (error) => mocks.listLocations.mockRejectedValue(error),
    ],
  ];

  it.each(cases)(
    "opens no form for %s: never empty values, never not found",
    async (_label, page, fail) => {
      fail(new outage.DataUnavailable());
      const markup = await html(page, props());
      expect(markup).toContain("Not available right now.");
      expect(markup).not.toContain("<form");
      expect(mocks.notFound).not.toHaveBeenCalled();
    },
  );

  it.each(cases)("throws a real bug on for %s", async (_label, page, fail) => {
    const bug = new TypeError("x is undefined");
    fail(bug);
    await expect(page(props())).rejects.toBe(bug);
  });
});

describe("adding a person in an outage", () => {
  type Fail = (error: Error) => void;
  const cases: [string, Record<string, unknown>, Fail][] = [
    [
      "reading the people to choose from",
      {},
      (error) => mocks.listDirectory.mockRejectedValue(error),
    ],
    [
      "reading the chosen manager",
      { manager: managerId },
      (error) => mocks.getPerson.mockRejectedValue(error),
    ],
    [
      "reading the departments",
      { manager: managerId },
      (error) => mocks.listDepartments.mockRejectedValue(error),
    ],
  ];

  it.each(cases)(
    "opens no form when %s fails: never a dropped manager, never an empty list",
    async (_label, query, fail) => {
      fail(new outage.DataUnavailable());
      const markup = await html(create, props(undefined, query));
      expect(markup).toContain("Not available right now.");
      expect(markup).not.toContain("<form");
      expect(markup).not.toContain("can no longer be chosen");
      expect(mocks.redirect).not.toHaveBeenCalled();
    },
  );

  it.each(cases)("throws a real bug on from %s", async (_label, query, fail) => {
    const bug = new TypeError("x is undefined");
    fail(bug);
    await expect(create(props(undefined, query))).rejects.toBe(bug);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
