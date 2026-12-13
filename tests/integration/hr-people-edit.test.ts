import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { ensurePersonCommand } from "@/lib/auth/provisioning";

import {
  appUrl,
  Browser,
  createTestUser,
  disableMembershipOnly,
  deleteTestUsers,
  expectNoCredentialLeaks,
  seedHrAccount,
  signedInBrowser,
  signIn,
  stores,
  type TestUser,
} from "./support";

/*
 * The HR People forms over HTTP: a member who manages people changes a record through the pages'
 * own actions, and every other caller is refused before anything is written: a member without
 * people.manage, a session without its second factor, and a post from another site or with no
 * Origin. Each action is posted as the browser's form would post it, to the built application.
 */

const fixtureManager = inject("fixtureManager");
const serverLogPath = inject("serverLogPath");
const unique = () => randomUUID().slice(0, 8);

/** The built application's id for each server action, by its exported name. */
const actionIds = (() => {
  const manifest = JSON.parse(
    readFileSync(join(process.cwd(), ".next/server/server-reference-manifest.json"), "utf8"),
  ) as { node: Record<string, { filename?: string; exportedName?: string }> };
  const ids = new Map<string, string>();
  for (const [id, entry] of Object.entries(manifest.node)) {
    if (entry.filename === "src/app/admin/people/actions.ts" && entry.exportedName) {
      ids.set(entry.exportedName, id);
    }
  }
  return ids;
})();

/**
 * The reply encoder Next.js ships for its own client, so a post is the body the browser's form
 * sends. It writes the form's entries before the root entry that refers to them; the server
 * decodes the body as it streams in, so a hand-made body with the root first arrives empty.
 */
const { encodeReply } = createRequire(import.meta.url)(
  "next/dist/compiled/react-server-dom-turbopack/client.node",
) as { encodeReply: (value: unknown) => Promise<FormData | string> };

type Posted = { status: number; kind: string | null; result: Record<string, unknown> | null };

/**
 * Posts an action as useActionState does: the previous state and the form, encoded as a React
 * reply, to the page the form is on. `origin` null sends no Origin; `site` sets Sec-Fetch-Site.
 */
async function post(
  browser: Browser,
  action: string,
  page: string,
  fields: Record<string, string>,
  { origin = new URL(appUrl).origin, site }: { origin?: string | null; site?: string } = {},
): Promise<Posted> {
  const id = actionIds.get(action);
  if (!id) throw new Error(`The build has no ${action}.`);
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  const body = await encodeReply([null, form]);
  const headers: Record<string, string> = { "next-action": id, accept: "text/x-component" };
  if (origin) headers.origin = origin;
  const sameSite = origin === new URL(appUrl).origin ? "same-origin" : "cross-site";
  if (site ?? origin) headers["sec-fetch-site"] = site ?? sameSite;
  const response = await browser.request(page, { method: "POST", headers, body });
  const match = response.body.match(/\{"kind":"[a-z_-]+"[^{}]*\}/);
  const result = match ? (JSON.parse(match[0]) as Record<string, unknown>) : null;
  return { status: response.status, kind: (result?.kind as string) ?? null, result };
}

/**
 * How many events a person's history page lists, as a member who manages people sees it. The
 * tests read the record and its history through the application's own pages.
 */
async function eventCount(id: string): Promise<number> {
  const page = await managerBrowser.get(`/admin/people/${id}/history`);
  expect(page.status).toBe(200);
  // Each event is a list item that starts with its action; the lines inside it have no class.
  return (page.body.match(/<li class="[^"]*"><span/g) ?? []).length;
}
const visibleText = (html: string) => html.replaceAll("<!-- -->", "");

/*
 * A people form carries data-action; the layout's sign-out form does not, so it is never mistaken
 * for one.
 */

/** A hidden field's value on a page, as the form would send it. */
const fieldOn = (html: string, name: string) =>
  html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1] ?? null;

let manager: TestUser;
let plain: TestUser;
let managerBrowser: Browser;
let plainBrowser: Browser;
let personId: string;
let rootId: string;

async function newPerson(label: string): Promise<string> {
  const { personId: id } = await ensurePersonCommand(stores, {
    employeeNumber: `ED-${unique().toUpperCase()}`,
    email: `edit.${label}.${unique()}@example.com`,
    given: "Edit",
    family: `Fixture${label}`,
    title: "Analyst",
    department: "EXE",
    location: "DUB",
    manager: fixtureManager,
  });
  return id;
}

/** The record's current version, read from its details page. */
async function versionOf(id: string): Promise<string> {
  const page = await managerBrowser.get(`/admin/people/${id}/edit/details`);
  expect(page.status).toBe(200);
  const version = fieldOn(page.body, "version");
  expect(version).toMatch(/^\d+$/);
  return version!;
}

const details = (id: string, version: string, family: string) => ({
  id,
  version,
  givenName: "Edit",
  familyName: family,
  jobTitle: "Senior analyst",
});

beforeAll(async () => {
  manager = await seedHrAccount("people-editor", true);
  plain = await seedHrAccount("people-viewer", false);
  managerBrowser = await signedInBrowser(manager);
  plainBrowser = await signedInBrowser(plain);
  personId = await newPerson("main");
  const root = await stores.provisioner.findPerson({ employeeNumber: fixtureManager });
  if (!root) throw new Error("The seeded root is missing.");
  rootId = root.personId;
}, 180_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

describe("a member who manages people", () => {
  it("changes details, and the person page says Saved. with the new name", async () => {
    const page = `/admin/people/${personId}/edit/details`;
    const family = `Renamed${unique()}`;
    const before = await eventCount(personId);
    const saved = await post(managerBrowser, "updateDetailsAction", page, {
      ...details(personId, await versionOf(personId), family),
    });
    expect(saved.kind, JSON.stringify(saved.result)).toBe("ok");
    expect(saved.result!.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await eventCount(personId)).toBe(before + 1);
    const shown = await managerBrowser.get(`/admin/people/${personId}?saved=1`);
    expect(visibleText(shown.body)).toContain("Saved.");
    expect(visibleText(shown.body)).toContain(family);
  });

  it("moves department and location, and puts on leave and back", async () => {
    const page = `/admin/people/${personId}/edit/organisation`;
    const form = (await managerBrowser.get(page)).body;
    const departmentId = form.match(/<option value="([0-9a-f]{24})">Engineering<\/option>/)?.[1];
    const locationId = form.match(/<option value="([0-9a-f]{24})">Madrid<\/option>/)?.[1];
    expect(departmentId && locationId).toBeTruthy();
    const moved = await post(managerBrowser, "updateOrganisationAction", page, {
      id: personId,
      version: fieldOn(form, "version")!,
      departmentId: departmentId!,
      locationId: locationId!,
      startDate: new Date().toISOString().slice(0, 10),
    });
    expect(moved.kind, JSON.stringify(moved.result)).toBe("ok");
    expect(visibleText((await managerBrowser.get(`/admin/people/${personId}`)).body)).toContain(
      "Engineering",
    );

    const leave = `/admin/people/${personId}/edit/leave`;
    for (const [field, status] of [
      ["start", "On leave"],
      ["end", "Active"],
    ]) {
      const result = await post(managerBrowser, "setLeaveAction", leave, {
        id: personId,
        version: await versionOf(personId),
        leave: field,
      });
      expect(result.kind, JSON.stringify(result.result)).toBe("ok");
      expect(visibleText((await managerBrowser.get(`/admin/people/${personId}`)).body)).toContain(
        `<dd>${status}</dd>`,
      );
    }
  });

  it("gets a conflict for a stale form, and the first change stays", async () => {
    const page = `/admin/people/${personId}/edit/details`;
    const version = await versionOf(personId);
    const first = `First${unique()}`;
    expect(
      (await post(managerBrowser, "updateDetailsAction", page, details(personId, version, first)))
        .kind,
    ).toBe("ok");
    const second = await post(
      managerBrowser,
      "updateDetailsAction",
      page,
      details(personId, version, `Second${unique()}`),
    );
    expect(second.kind, JSON.stringify(second.result)).toBe("conflict");
    expect(visibleText((await managerBrowser.get(`/admin/people/${personId}`)).body)).toContain(
      first,
    );
  });

  it("adds a person under a chosen manager, and refuses a duplicate employee number", async () => {
    const page = `/admin/people/new?manager=${rootId}`;
    const form = (await managerBrowser.get(page)).body;
    expect(form).toContain('name="employeeNumber"');
    const option = (name: string) =>
      form.match(new RegExp(`<option value="([0-9a-f]{24})">${name}</option>`))?.[1] ?? "";
    const employeeNumber = `NEW-${unique().toUpperCase()}`;
    const fields = (email: string) => ({
      employeeNumber,
      workEmail: email,
      givenName: "Newly",
      familyName: `Added${unique()}`,
      jobTitle: "Analyst",
      departmentId: option("Finance"),
      locationId: option("Dublin"),
      startDate: new Date().toISOString().slice(0, 10),
      managerId: rootId,
      employmentStatus: "active",
    });
    const created = await post(
      managerBrowser,
      "createPersonAction",
      page,
      fields(`newly.added.${unique()}@example.com`),
    );
    expect(created.kind, JSON.stringify(created.result)).toBe("ok");
    expect(created.result!.personId).toMatch(/^[0-9a-f]{24}$/);
    expect(await eventCount(String(created.result!.personId))).toBe(1);

    const again = await post(
      managerBrowser,
      "createPersonAction",
      page,
      fields(`newly.again.${unique()}@example.com`),
    );
    expect(again.kind, JSON.stringify(again.result)).toBe("conflict");
    expect(String(again.result!.message)).toContain("employeeNumber");
    expect((await stores.provisioner.findPerson({ employeeNumber }))?.personId).toBe(
      created.result!.personId,
    );
  });
});

describe("a member without people.manage", () => {
  it("sees no edit links and no forms, and a forged post is forbidden", async () => {
    expect((await plainBrowser.get(`/admin/people/${personId}`)).body).not.toContain("/edit/");
    for (const path of ["details", "organisation", "leave"]) {
      const page = await plainBrowser.get(`/admin/people/${personId}/edit/${path}`);
      expect(page.status).toBe(200);
      expect(page.body).not.toContain("data-action=");
    }
    expect((await plainBrowser.get(`/admin/people/new?manager=${rootId}`)).body).not.toContain(
      "data-action=",
    );
    const before = await eventCount(personId);
    const forged = await post(
      plainBrowser,
      "updateDetailsAction",
      `/admin/people/${personId}/edit/details`,
      details(personId, await versionOf(personId), "Forged"),
    );
    expect(forged.kind, JSON.stringify(forged.result)).toBe("forbidden");
    expect(await eventCount(personId)).toBe(before);
  });
});

describe("a session without its second factor", () => {
  it("is sent to the challenge from an edit page, and its post is refused", async () => {
    const aal1 = new Browser();
    expect((await signIn(aal1, manager)).location).toBe("/auth/two-factor");
    const page = `/admin/people/${personId}/edit/details`;
    const opened = await aal1.get(page);
    expect(opened.status).toBe(307);
    expect(opened.location).toBe(`/auth/two-factor?${new URLSearchParams({ returnTo: page })}`);

    const before = await eventCount(personId);
    const refused = await post(
      aal1,
      "updateDetailsAction",
      page,
      details(personId, await versionOf(personId), "Aalone"),
    );
    expect(refused.kind, JSON.stringify(refused.result)).toBe("second-factor");
    expect(await eventCount(personId)).toBe(before);
  });
});

describe("a post from outside the application", () => {
  /** How often the server log shows Next.js refusing an action request before any action ran. */
  const nextRefusals = () =>
    readFileSync(serverLogPath, "utf8").split("Invalid Server Actions request").length - 1;

  it.each([
    ["no Origin", { origin: null }],
    ["a cross-site fetch", { site: "cross-site" }],
  ])("with %s is refused by the action's own check, with no change", async (_case, options) => {
    const page = `/admin/people/${personId}/edit/details`;
    const version = await versionOf(personId);
    const before = await eventCount(personId);
    const posted = await post(
      managerBrowser,
      "updateDetailsAction",
      page,
      details(personId, version, `Outside${unique()}`),
      options,
    );
    expect(posted.status).toBe(200);
    expect(posted.kind, JSON.stringify(posted.result)).toBe("forbidden");
    expect(await versionOf(personId)).toBe(version);
    expect(await eventCount(personId)).toBe(before);
  });

  it("with a foreign Origin is refused by Next.js before the action runs, with no change", async () => {
    const page = `/admin/people/${personId}/edit/details`;
    const version = await versionOf(personId);
    const before = await eventCount(personId);
    const refusals = nextRefusals();
    const posted = await post(
      managerBrowser,
      "updateDetailsAction",
      page,
      details(personId, version, `Foreign${unique()}`),
      { origin: "https://elsewhere.example.com" },
    );
    expect(posted.kind).toBeNull();
    expect(posted.status).toBe(500);
    // Only this refusal explains the error: an action that failed would answer 200 with a result.
    await expect.poll(nextRefusals).toBe(refusals + 1);
    expect(await versionOf(personId)).toBe(version);
    expect(await eventCount(personId)).toBe(before);
  });
});

describe("accounts that are not HR members", () => {
  const routes = () => [
    `/admin/people/${personId}/edit/details`,
    `/admin/people/${personId}/edit/organisation`,
    `/admin/people/${personId}/edit/leave`,
    `/admin/people/new?manager=${rootId}`,
  ];

  it.each([
    ["an employee", async () => signedInBrowser(await createTestUser("employee", "people-edit"))],
    ["a manager", async () => signedInBrowser(await createTestUser("manager", "people-edit"))],
    [
      "a disabled HR member",
      async () => {
        const member = await seedHrAccount("people-edit-disabled", true);
        const browser = await signedInBrowser(member);
        await disableMembershipOnly(member);
        return browser;
      },
    ],
  ])("%s is sent away from every edit route, and its post is forbidden", async (_case, open) => {
    const browser = await open();
    for (const path of routes()) {
      const response = await browser.get(path);
      expect(response.status, path).toBe(307);
      expect(response.location, path).toBe("/access-denied");
      expect(response.body, path).not.toContain("data-action=");
    }
    const page = `/admin/people/${personId}/edit/details`;
    const version = await versionOf(personId);
    const before = await eventCount(personId);
    const posted = await post(
      browser,
      "updateDetailsAction",
      page,
      details(personId, version, `Refused${unique()}`),
    );
    expect(posted.status).toBe(200);
    expect(posted.kind, JSON.stringify(posted.result)).toBe("forbidden");
    expect(await versionOf(personId)).toBe(version);
    expect(await eventCount(personId)).toBe(before);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
