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
    getPersonAccount: vi.fn(),
    listDirectory: vi.fn(),
    listReports: vi.fn(),
    listHistory: vi.fn(),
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
  getPersonAccount: mocks.getPersonAccount,
  listDirectory: mocks.listDirectory,
  listReports: mocks.listReports,
}));
vi.mock("@/lib/data/access/audit", () => ({ listHistory: mocks.listHistory }));
vi.mock("@/lib/data/access/org", () => ({
  listDepartments: mocks.listDepartments,
  listLocations: mocks.listLocations,
}));

const PeopleLayout = (await import("./layout")).default;
const layoutModule = await import("./layout");
const directoryModule = await import("./page");
const personModule = await import("./[id]/page");
const teamModule = await import("./[id]/team/page");
const historyModule = await import("./[id]/history/page");

const capabilities = { isHr: true };
const personId = "64b7f0c2a1b2c3d4e5f60710";
const managerId = "64b7f0c2a1b2c3d4e5f60711";
const accountId = "0f0e0d0c-0b0a-4908-8706-050403020100";
const person = {
  id: personId,
  name: { given: "Morgan", family: "Hale" },
  jobTitle: "Accountant",
  employmentStatus: "active",
  startDate: new Date("2026-01-05"),
  managerId,
  workEmail: "morgan.hale@example.com",
  version: 3,
};
const anonymisedManager = {
  id: managerId,
  anonymisedAt: new Date(),
  employmentStatus: "terminated",
};

/** A promise that records whether anything read it. */
function watched<T>(value: T) {
  const state = { read: false };
  const promise = {
    then(resolve: (value: T) => unknown, reject?: (error: unknown) => unknown) {
      state.read = true;
      return Promise.resolve(value).then(resolve, reject);
    },
  } as unknown as Promise<T>;
  return { promise, state };
}

type Props = { params?: Promise<{ id: string }>; searchParams?: Promise<Record<string, unknown>> };
type Page = (props: Props) => Promise<ReactElement>;

const pages: [string, Page][] = [
  ["the directory", directoryModule.default as Page],
  ["a person", personModule.default as Page],
  ["a team", teamModule.default as Page],
  ["a history", historyModule.default as Page],
];

const html = async (page: Page, props: Props) => renderToStaticMarkup(await page(props));

/** The exact place a page redirected to, so a refused link and a changed list stay told apart. */
const redirectOf = async (render: Promise<unknown>) => {
  const error = (await render.then(
    () => null,
    (thrown: unknown) => thrown,
  )) as Error | null;
  expect(error?.message).toMatch(/^REDIRECT /);
  return error!.message.slice("REDIRECT ".length);
};
const changedList = { people: [], next: null, listChanged: true };
const notice = "The list changed while you were paging.";
const props = (id = personId, query: Record<string, unknown> = {}): Props => ({
  params: Promise.resolve({ id }),
  searchParams: Promise.resolve(query),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recording.down = false;
  mocks.requireHrAccess.mockResolvedValue({ capabilities });
  mocks.getPerson.mockImplementation(async (_caps, id) =>
    id === personId ? person : id === managerId ? anonymisedManager : null,
  );
  mocks.getPersonAccount.mockResolvedValue({ accountId });
  mocks.listDirectory.mockResolvedValue({ people: [person], next: null });
  mocks.listReports.mockResolvedValue({ people: [anonymisedManager], next: null });
  mocks.listHistory.mockResolvedValue({ events: [], next: null });
  mocks.listDepartments.mockResolvedValue([]);
  mocks.listLocations.mockResolvedValue([]);
});

describe("every HR People page", () => {
  it.each(pages)(
    "%s checks HR access before reading params, notFound or any data",
    async (_name, page) => {
      mocks.requireHrAccess.mockRejectedValue(new Error("REDIRECT /access-denied"));
      const params = watched({ id: "not-an-id" });
      const searchParams = watched({});
      await expect(
        page({ params: params.promise, searchParams: searchParams.promise }),
      ).rejects.toThrow("REDIRECT /access-denied");
      expect(params.state.read).toBe(false);
      expect(searchParams.state.read).toBe(false);
      expect(mocks.notFound).not.toHaveBeenCalled();
      for (const read of [
        mocks.getPerson,
        mocks.listDirectory,
        mocks.listReports,
        mocks.listHistory,
      ]) {
        expect(read).not.toHaveBeenCalled();
      }
    },
  );

  it("checks HR access in the layout too", async () => {
    mocks.requireHrAccess.mockRejectedValue(new Error("REDIRECT /access-denied"));
    await expect(PeopleLayout({ children: null } as never)).rejects.toThrow("REDIRECT");
  });

  it("sends no Referer from any of them, and renders each on every request", () => {
    expect(layoutModule.metadata).toMatchObject({ referrer: "no-referrer" });
    for (const routeModule of [
      layoutModule,
      directoryModule,
      personModule,
      teamModule,
      historyModule,
    ]) {
      expect(routeModule.dynamic).toBe("force-dynamic");
    }
  });

  it.each(pages.slice(1))("%s answers a malformed id with not found", async (_name, page) => {
    await expect(page(props("not-an-id"))).rejects.toThrow("NOT_FOUND");
    expect(mocks.listReports).not.toHaveBeenCalled();
    expect(mocks.listHistory).not.toHaveBeenCalled();
  });
});

describe("the directory", () => {
  it.each([
    ["an unknown include", { include: "everything", department: "nope" }],
    ["repeated values", { include: ["all", "all"], department: ["a", "b"] }],
  ])("falls back to the default filter for %s", async (_case, query) => {
    await html(directoryModule.default as Page, props(personId, query));
    expect(mocks.listDirectory).toHaveBeenCalledWith(capabilities, {
      include: "current",
      departmentId: undefined,
      after: undefined,
    });
  });

  it("goes back to the first page, keeping the filter, for a bad link", async () => {
    mocks.listDirectory.mockRejectedValue(new mocks.PageLinkRefused("stale"));
    const department = "64b7f0c2a1b2c3d4e5f60701";
    await expect(
      (directoryModule.default as Page)(
        props(personId, { include: "all", department, after: "x" }),
      ),
    ).rejects.toThrow(`REDIRECT /admin/people?include=all&department=${department}`);
  });

  it("goes back to the first page, keeping the filter, without the notice, for a bad link", async () => {
    mocks.listDirectory.mockRejectedValue(new mocks.PageLinkRefused("stale"));
    expect(
      await redirectOf(
        (directoryModule.default as Page)(props(personId, { include: "all", after: "x" })),
      ),
    ).toBe("/admin/people?include=all");
  });

  it("goes back to the first page with the notice when the list changed", async () => {
    mocks.listDirectory.mockResolvedValue(changedList);
    const department = "64b7f0c2a1b2c3d4e5f60701";
    expect(
      await redirectOf(
        (directoryModule.default as Page)(props(personId, { department, after: "x" })),
      ),
    ).toBe(`/admin/people?department=${department}&changed=1`);
  });

  it("shows the notice on the first page only", async () => {
    const first = await html(directoryModule.default as Page, props(personId, { changed: "1" }));
    expect(first).toContain(notice);
    const later = await html(
      directoryModule.default as Page,
      props(personId, { changed: "1", after: "x" }),
    );
    expect(later).not.toContain(notice);
    expect(await html(directoryModule.default as Page, props())).not.toContain(notice);
  });

  it("links the next page with the filter and the link the read returned", async () => {
    mocks.listDirectory.mockResolvedValue({ people: [person], next: "NEXTLINK" });
    const page = await html(directoryModule.default as Page, props(personId, { include: "all" }));
    expect(page).toContain('href="/admin/people?include=all&amp;after=NEXTLINK"');
  });
});

describe("a person", () => {
  it("shows the record, and an anonymised manager by the label", async () => {
    const page = await html(personModule.default as Page, props());
    expect(page).toContain("<bdi>Morgan Hale</bdi>");
    expect(page).toContain("morgan.hale@example.com");
    expect(page).toContain(`href="/admin/people/${managerId}"`);
    expect(page).toContain("<bdi>Anonymised record</bdi>");
  });

  it("titles an anonymised person by the label", async () => {
    mocks.getPerson.mockResolvedValue({ ...anonymisedManager, id: personId });
    const page = await html(personModule.default as Page, props());
    expect(page).toContain("<bdi>Anonymised record</bdi></h1>");
  });
});

describe("a person's record while access recording is down", () => {
  const banner = "Access recording is down.";

  it.each([
    ["the person", personModule.default as Page],
    ["a team", teamModule.default as Page],
    ["a history", historyModule.default as Page],
  ])("still shows %s, with the notice, and only then", async (_name, page) => {
    expect(await html(page, props())).not.toContain(banner);
    mocks.recording.down = true;
    const shown = await html(page, props());
    expect(shown).toContain(banner);
    expect(shown).toContain("<bdi>Morgan Hale</bdi>");
  });
});

describe("the change links", () => {
  const manages = { isHr: true, managesPeople: true };

  it("are shown on a person and the directory only to a member who manages people", async () => {
    const plain = await html(personModule.default as Page, props());
    expect(plain).not.toContain("/edit/");
    expect(await html(directoryModule.default as Page, props())).not.toContain("Add a person");

    mocks.requireHrAccess.mockResolvedValue({ capabilities: manages });
    const shown = await html(personModule.default as Page, props());
    for (const path of ["details", "organisation", "leave"]) {
      expect(shown).toContain(`/admin/people/${personId}/edit/${path}`);
    }
    expect(shown).toContain("Put on leave");
    for (const path of ["account", "status"]) {
      expect(plain).not.toContain(`/admin/people/${personId}/${path}`);
      expect(shown).toContain(`href="/admin/people/${personId}/${path}"`);
    }
    expect(await html(directoryModule.default as Page, props())).toContain("/admin/people/new");
  });

  it("are not shown for a leaver or an anonymised record", async () => {
    mocks.requireHrAccess.mockResolvedValue({ capabilities: manages });
    for (const record of [
      { ...person, employmentStatus: "terminated", leftOn: new Date("2026-06-30") },
      { ...person, anonymisedAt: new Date() },
    ]) {
      mocks.getPerson.mockImplementation(async (_caps, id) => (id === personId ? record : null));
      const markup = await html(personModule.default as Page, props());
      expect(markup).not.toContain("/edit/");
      // A leaver keeps the account and status links: enabling and returning are made there.
      expect(markup.includes(`/admin/people/${personId}/status`)).toBe(!("anonymisedAt" in record));
    }
  });

  it("offer a return from leave for a person on leave", async () => {
    mocks.requireHrAccess.mockResolvedValue({ capabilities: manages });
    mocks.getPerson.mockImplementation(async (_caps, id) =>
      id === personId ? { ...person, employmentStatus: "on_leave" } : null,
    );
    expect(await html(personModule.default as Page, props())).toContain("Return from leave");
  });

  it("say Saved. once after a change, and only for saved=1", async () => {
    expect(await html(personModule.default as Page, props(personId, { saved: "1" }))).toContain(
      '<p role="status">Saved.</p>',
    );
    expect(
      await html(personModule.default as Page, props(personId, { saved: "yes" })),
    ).not.toContain("Saved.");
  });
});

describe("a team", () => {
  it("lists the reports, an anonymised one by the label", async () => {
    const page = await html(teamModule.default as Page, props());
    expect(mocks.listReports).toHaveBeenCalledWith(capabilities, personId, { after: undefined });
    expect(page).toContain("<bdi>Anonymised record</bdi>");
  });

  it("goes back to the first page for a bad link, and with the notice for a changed list", async () => {
    mocks.listReports.mockRejectedValue(new mocks.PageLinkRefused("stale"));
    expect(await redirectOf((teamModule.default as Page)(props(personId, { after: "x" })))).toBe(
      `/admin/people/${personId}/team`,
    );
    mocks.listReports.mockResolvedValue(changedList);
    expect(await redirectOf((teamModule.default as Page)(props(personId, { after: "x" })))).toBe(
      `/admin/people/${personId}/team?changed=1`,
    );
    mocks.listReports.mockResolvedValue({ people: [], next: null });
    const first = await html(teamModule.default as Page, props(personId, { changed: "1" }));
    expect(first).toContain(notice);
  });
});

describe("a history", () => {
  it("reads the person's and their account's events, and never shows the account id", async () => {
    mocks.listHistory.mockResolvedValue({
      events: [
        {
          id: "64b7f0c2a1b2c3d4e5f60799",
          at: new Date("2026-11-30T09:15:00Z"),
          action: "membership.role",
          actor: { kind: "cli" },
          target: { type: "membership", id: accountId },
          before: { role: "employee", version: 1 },
          after: { role: "manager", version: 2 },
        },
      ],
      next: "OLDER",
    });
    const page = await html(historyModule.default as Page, props());
    expect(mocks.listHistory).toHaveBeenCalledWith(
      capabilities,
      [
        { type: "person", id: personId },
        { type: "membership", id: accountId },
      ],
      { before: undefined },
    );
    expect(page).toContain("Role: Employee → Manager");
    expect(page).toContain(`href="/admin/people/${personId}/history?before=OLDER"`);
    expect(page).not.toContain(accountId);
  });

  it("reads the person's events only when they have no account", async () => {
    mocks.getPersonAccount.mockResolvedValue(null);
    await html(historyModule.default as Page, props());
    expect(mocks.listHistory).toHaveBeenCalledWith(
      capabilities,
      [{ type: "person", id: personId }],
      {
        before: undefined,
      },
    );
  });

  it("goes back to the first page for a bad link, and with the notice for a changed list", async () => {
    mocks.listHistory.mockRejectedValue(new mocks.PageLinkRefused("stale"));
    expect(
      await redirectOf((historyModule.default as Page)(props(personId, { before: "x" }))),
    ).toBe(`/admin/people/${personId}/history`);
    mocks.listHistory.mockResolvedValue({ events: [], next: null, listChanged: true });
    expect(
      await redirectOf((historyModule.default as Page)(props(personId, { before: "x" }))),
    ).toBe(`/admin/people/${personId}/history?changed=1`);
    mocks.listHistory.mockResolvedValue({ events: [], next: null });
    const first = await html(historyModule.default as Page, props(personId, { changed: "1" }));
    expect(first).toContain(notice);
  });
});

describe("a person's record in an outage", () => {
  type Fail = (error: Error) => void;
  const page = personModule.default as Page;
  const only = (failing: string) => (error: Error) =>
    mocks.getPerson.mockImplementation(async (_caps, id: string) => {
      if (id === failing) throw error;
      return id === personId ? person : anonymisedManager;
    });
  const cases: [string, Fail][] = [
    ["the person", only(personId)],
    ["their manager", only(managerId)],
    ["the departments", (error) => mocks.listDepartments.mockRejectedValue(error)],
    ["the locations", (error) => mocks.listLocations.mockRejectedValue(error)],
  ];

  it.each(cases)("says it can't be read when %s can't: never not found", async (_label, fail) => {
    fail(new outage.DataUnavailable());
    const markup = await html(page, props());
    expect(markup).toContain("Not available right now.");
    expect(markup).not.toContain(person.workEmail);
    expect(mocks.notFound).not.toHaveBeenCalled();
  });

  it.each(cases)("throws a real bug on from reading %s", async (_label, fail) => {
    const bug = new TypeError("x is undefined");
    fail(bug);
    await expect(page(props())).rejects.toBe(bug);
  });
});

describe("the people list, a team and a history in an outage", () => {
  type Fail = (error: Error) => void;
  const rejects =
    (mock: ReturnType<typeof vi.fn>): Fail =>
    (error) =>
      mock.mockRejectedValue(error);
  const list = directoryModule.default as Page;
  const team = teamModule.default as Page;
  const history = historyModule.default as Page;
  const cases: [string, Page, Fail][] = [
    ["the list, reading the people", list, rejects(mocks.listDirectory)],
    ["the list, reading the departments", list, rejects(mocks.listDepartments)],
    ["a team, reading the person", team, rejects(mocks.getPerson)],
    ["a team, reading the reports", team, rejects(mocks.listReports)],
    ["a team, reading the locations", team, rejects(mocks.listLocations)],
    ["a history, reading the person", history, rejects(mocks.getPerson)],
    ["a history, reading the account", history, rejects(mocks.getPersonAccount)],
    ["a history, reading the events", history, rejects(mocks.listHistory)],
    ["a history, reading the departments", history, rejects(mocks.listDepartments)],
  ];

  it.each(cases)(
    "shows not available from %s: never an empty list, never not found",
    async (_label, page, fail) => {
      fail(new outage.DataUnavailable());
      const markup = await html(page, props());
      expect(markup).toContain("Not available right now.");
      expect(markup).not.toContain(person.workEmail);
      expect(mocks.notFound).not.toHaveBeenCalled();
      expect(mocks.redirect).not.toHaveBeenCalled();
    },
  );

  it.each(cases)("throws a real bug on from %s", async (_label, page, fail) => {
    const bug = new TypeError("x is undefined");
    fail(bug);
    await expect(page(props())).rejects.toBe(bug);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
