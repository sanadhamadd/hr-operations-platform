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
    getMembership: vi.fn(),
    listDirectory: vi.fn(),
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
  getMembership: mocks.getMembership,
  listDirectory: mocks.listDirectory,
}));
// The forms are client components tested on their own; here each renders what it was given.
vi.mock("@/components/people/account/forms", () => {
  const form = (name: string) =>
    function MockForm(props: object) {
      return <form data-form={name}>{JSON.stringify(props)}</form>;
    };
  return {
    InviteForm: form("invite"),
    RoleForm: form("role"),
    DisableForm: form("disable"),
    EnableForm: form("enable"),
    ManagerForm: form("manager"),
    TerminateForm: form("terminate"),
    ReturnForm: form("return"),
  };
});

type Props = { params?: Promise<{ id: string }>; searchParams?: Promise<Record<string, unknown>> };
type Page = (props: Props) => Promise<ReactElement>;

const accountPage = (await import("./page")).default as Page;
const statusPage = (await import("../status/page")).default as Page;

const personId = "64b7f0c2a1b2c3d4e5f60710";
const managerId = "64b7f0c2a1b2c3d4e5f60711";
const viewerId = "64b7f0c2a1b2c3d4e5f60712";
const person = {
  id: personId,
  name: { given: "Morgan", family: "Hale" },
  employmentStatus: "active",
  managerId,
  workEmail: "morgan.hale@example.com",
  version: 3,
};
const manager = { ...person, id: managerId, name: { given: "Rowan", family: "Ellis" } };
const membership = {
  accountId: "0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9",
  role: "manager",
  status: "active",
  version: 5,
  holdsPeopleManage: false,
};
const manages = { isHr: true, managesPeople: true, personId: viewerId };

const props = (query: Record<string, unknown> = {}, id = personId): Props => ({
  params: Promise.resolve({ id }),
  searchParams: Promise.resolve(query),
});
const html = async (page: Page, query?: Record<string, unknown>) =>
  renderToStaticMarkup(await page(props(query))).replaceAll("<!-- -->", "");
const formsIn = (markup: string) =>
  [...markup.matchAll(/data-form="([a-z]+)"/g)].map((match) => match[1]);

let records: Record<string, object>;
beforeEach(() => {
  vi.clearAllMocks();
  mocks.recording.down = false;
  records = { [personId]: person, [managerId]: manager };
  mocks.requireHrAccess.mockResolvedValue({ capabilities: manages });
  mocks.getPerson.mockImplementation(async (_caps, id: string) => records[id] ?? null);
  mocks.getMembership.mockResolvedValue(membership);
  mocks.listDirectory.mockResolvedValue({ people: [person, manager], next: null });
});

describe("the account and status pages while access recording is down", () => {
  it.each([
    ["account", () => accountPage],
    ["status", () => statusPage],
  ])("show the %s page with the notice, with and without people.manage", async (_name, pageOf) => {
    const banner = "Access recording is down.";
    expect(await html(pageOf())).not.toContain(banner);
    mocks.recording.down = true;
    expect(await html(pageOf())).toContain(banner);
    mocks.requireHrAccess.mockResolvedValue({ capabilities: { ...manages, managesPeople: false } });
    expect(await html(pageOf())).toContain(banner);
  });
});

describe("the account page", () => {
  it("starts from the HR check, and is not found for a missing person", async () => {
    await expect(accountPage(props({}, managerId.replace("11", "99")))).rejects.toThrow(
      "NOT_FOUND",
    );
    expect(mocks.requireHrAccess).toHaveBeenCalled();
  });

  it("shows no form and reads no membership without people.manage", async () => {
    mocks.requireHrAccess.mockResolvedValue({ capabilities: { ...manages, managesPeople: false } });
    const markup = await html(accountPage);
    expect(formsIn(markup)).toEqual([]);
    expect(markup).toContain("people.manage permission");
    expect(mocks.getMembership).not.toHaveBeenCalled();
  });

  it("offers the invitation to a current person with a work email and no account", async () => {
    mocks.getMembership.mockResolvedValue(null);
    const markup = await html(accountPage);
    expect(markup).toContain("This person has no account.");
    expect(formsIn(markup)).toEqual(["invite"]);
  });

  it.each([
    [{ anonymisedAt: new Date() }, "Anonymised records cannot be invited."],
    [{ employmentStatus: "terminated" }, "This person has left, so they cannot be invited."],
    [{ workEmail: undefined }, "This person has no work email to invite."],
  ])("says why a person without an account cannot be invited (%o)", async (change, reason) => {
    records[personId] = { ...person, ...change };
    mocks.getMembership.mockResolvedValue(null);
    const markup = await html(accountPage);
    expect(formsIn(markup)).toEqual([]);
    expect(markup).toContain(reason.replaceAll("'", "&#x27;"));
  });

  it("offers the role and disable forms for an active account, with its version", async () => {
    const markup = await html(accountPage);
    expect(formsIn(markup)).toEqual(["role", "disable"]);
    expect(markup).toContain(`&quot;accountId&quot;:&quot;${membership.accountId}&quot;`);
    expect(markup).toContain("&quot;version&quot;:5");
  });

  it("offers an hr member demotion only, as any other role change", async () => {
    mocks.getMembership.mockResolvedValue({ ...membership, role: "hr" });
    const markup = await html(accountPage);
    expect(formsIn(markup)).toEqual(["role", "disable"]);
    expect(markup).toContain("&quot;role&quot;:&quot;hr&quot;");
    expect(markup).toContain("makes them an employee or a manager");
  });

  it("replaces the role and disable forms for a people.manage holder", async () => {
    mocks.getMembership.mockResolvedValue({ ...membership, holdsPeopleManage: true });
    const markup = await html(accountPage);
    expect(formsIn(markup)).toEqual([]);
    expect(markup).toContain("Revoke people.manage from the command line first.");
  });

  it("offers enabling for a disabled account, and says a leaver is returned elsewhere", async () => {
    mocks.getMembership.mockResolvedValue({ ...membership, status: "disabled" });
    expect(formsIn(await html(accountPage))).toEqual(["enable"]);
    records[personId] = { ...person, employmentStatus: "terminated" };
    const markup = await html(accountPage);
    expect(formsIn(markup)).toEqual(["enable"]);
    expect(markup).toContain("Enabling does not return a leaver; use the status page.");
  });

  it("offers nothing on the member's own account", async () => {
    mocks.requireHrAccess.mockResolvedValue({
      capabilities: { ...manages, personId },
    });
    const markup = await html(accountPage);
    expect(formsIn(markup)).toEqual([]);
    expect(markup).toContain("You cannot change your own account here.");
  });

  it("passes a chosen current person as who the reports move to, and drops any other", async () => {
    let markup = await html(accountPage, { reassignTo: managerId });
    expect(markup).toContain(`&quot;reassignTo&quot;:&quot;${managerId}&quot;`);
    expect(markup).toContain("Their reports move to: <bdi>Rowan Ellis</bdi>");

    records[managerId] = { ...manager, employmentStatus: "terminated" };
    markup = await html(accountPage, { reassignTo: managerId });
    expect(markup).not.toContain("&quot;reassignTo&quot;");
    expect(markup).toContain("That person can no longer be chosen.");
  });

  it("lists one page of current people to choose from, without the person", async () => {
    mocks.listDirectory.mockResolvedValue({ people: [person, manager], next: managerId });
    const markup = await html(accountPage, { pick: "reassignTo" });
    expect(mocks.listDirectory).toHaveBeenCalledWith(manages, {
      include: "current",
      after: undefined,
    });
    expect(formsIn(markup)).toEqual([]);
    expect(markup).toContain(`href="/admin/people/${personId}/account?reassignTo=${managerId}"`);
    expect(markup).not.toContain(`reassignTo=${personId}`);
    expect(markup).toContain(`pick=reassignTo&amp;after=${managerId}`);
  });

  it("starts the list again when a page link is refused", async () => {
    mocks.listDirectory.mockRejectedValue(new mocks.PageLinkRefused());
    await expect(accountPage(props({ pick: "reassignTo", after: "x" }))).rejects.toThrow(
      `REDIRECT /admin/people/${personId}/account?pick=reassignTo`,
    );
  });

  it("says Saved. once after a change", async () => {
    expect(await html(accountPage, { saved: "1" })).toContain('<p role="status">Saved.</p>');
    expect(await html(accountPage)).not.toContain("Saved.");
  });
});

describe("the status page", () => {
  it("shows no form without people.manage, nor for an anonymised record", async () => {
    mocks.requireHrAccess.mockResolvedValue({ capabilities: { ...manages, managesPeople: false } });
    expect(formsIn(await html(statusPage))).toEqual([]);
    mocks.requireHrAccess.mockResolvedValue({ capabilities: manages });
    records[personId] = { ...person, anonymisedAt: new Date() };
    expect(formsIn(await html(statusPage))).toEqual([]);
  });

  it("asks for a new manager before showing the manager form, then shows it", async () => {
    let markup = await html(statusPage);
    expect(formsIn(markup)).toEqual(["terminate"]);
    expect(markup).toContain(`href="/admin/people/${personId}/status?pick=manager"`);

    markup = await html(statusPage, { manager: managerId });
    expect(formsIn(markup)).toEqual(["manager", "terminate"]);
    expect(markup).toContain(`&quot;managerId&quot;:&quot;${managerId}&quot;`);
  });

  it("shows the root person's text instead of the manager and terminate forms", async () => {
    records[personId] = { ...person, managerId: null };
    const markup = await html(statusPage);
    expect(formsIn(markup)).toEqual([]);
    expect(markup).toContain("transferring the root");
  });

  it("offers no terminate form on the member's own record", async () => {
    mocks.requireHrAccess.mockResolvedValue({ capabilities: { ...manages, personId } });
    const markup = await html(statusPage, { manager: managerId });
    expect(formsIn(markup)).toEqual(["manager"]);
    expect(markup).toContain("You cannot record your own leaving here.");
  });

  it("offers a leaver's return only once a current manager is chosen", async () => {
    records[personId] = { ...person, employmentStatus: "terminated" };
    let markup = await html(statusPage);
    expect(formsIn(markup)).toEqual([]);
    expect(markup).toContain("Choose their manager on return");
    markup = await html(statusPage, { manager: managerId });
    expect(formsIn(markup)).toEqual(["return"]);
  });

  it("never offers the person as their own manager", async () => {
    const markup = await html(statusPage, { manager: personId });
    expect(formsIn(markup)).toEqual(["terminate"]);
    expect(markup).toContain("That person can no longer be chosen.");
  });

  it("keeps a choice made earlier when choosing the next", async () => {
    const markup = await html(statusPage, { manager: managerId });
    expect(markup).toContain(
      `href="/admin/people/${personId}/status?manager=${managerId}&amp;pick=reassignTo"`,
    );
  });
});

describe("the account and status pages in an outage", () => {
  type Fail = (error: Error) => void;
  /** Only this person's read fails; the others are read as usual. */
  const personFails =
    (failing: string): Fail =>
    (error) =>
      mocks.getPerson.mockImplementation(async (_caps, id: string) => {
        if (id === failing) throw error;
        return records[id] ?? null;
      });
  const directoryFails: Fail = (error) => mocks.listDirectory.mockRejectedValue(error);
  const cases: [string, Page, Record<string, unknown>, Fail][] = [
    ["the account page, reading the person", accountPage, {}, personFails(personId)],
    [
      "the account page, reading the account",
      accountPage,
      {},
      (error) => mocks.getMembership.mockRejectedValue(error),
    ],
    [
      "the account page, reading the people to choose from",
      accountPage,
      { pick: "reassignTo" },
      directoryFails,
    ],
    [
      "the account page, reading who reports move to",
      accountPage,
      { reassignTo: managerId },
      personFails(managerId),
    ],
    ["the status page, reading the person", statusPage, {}, personFails(personId)],
    [
      "the status page, reading the people to choose from",
      statusPage,
      { pick: "manager" },
      directoryFails,
    ],
    [
      "the status page, reading the chosen manager",
      statusPage,
      { manager: managerId },
      personFails(managerId),
    ],
  ];

  it.each(cases)(
    "opens no form from %s: never no account, never a dropped choice, never not found",
    async (_label, page, query, fail) => {
      fail(new outage.DataUnavailable());
      const markup = await html(page, query);
      expect(markup).toContain("Not available right now.");
      expect(formsIn(markup)).toEqual([]);
      expect(markup).not.toMatch(/has no account|can no longer be chosen/);
      expect(mocks.notFound).not.toHaveBeenCalled();
      expect(mocks.redirect).not.toHaveBeenCalled();
    },
  );

  it.each(cases)("throws a real bug on from %s", async (_label, page, query, fail) => {
    const bug = new TypeError("x is undefined");
    fail(bug);
    await expect(page(props(query))).rejects.toBe(bug);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
