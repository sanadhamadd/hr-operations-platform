import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { ensurePersonCommand } from "@/lib/auth/provisioning";
import { freshChallengePath } from "@/lib/auth/two-factor";

import { passFreshChallenge } from "./factor-trust";
import {
  appUrl,
  Browser,
  createTestUser,
  deleteTestUsers,
  disableMembershipOnly,
  enrolledFactorOf,
  expectNoCredentialLeaks,
  seedHrAccount,
  signedInBrowser,
  stores,
  trackUser,
  type TestUser,
} from "./support";

/*
 * The account and status pages over HTTP: a member who manages people invites a person, changes
 * a role, disables and enables an account, changes a manager, records a leaver and brings them
 * back, each behind a recent code; and every other caller is refused before anything is written.
 * Each action is posted as the browser's form would post it, to the built application.
 */

const fixtureManager = inject("fixtureManager");
const serverLogPath = inject("serverLogPath");
const unique = () => randomUUID().slice(0, 8);
/** The longest window a change here allows: the newest code must be younger than this. */
const freshSeconds = 300;
const enableSeconds = 60;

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

/** The reply encoder Next.js ships for its own client, so a post is the body a form sends. */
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

const visibleText = (html: string) => html.replaceAll("<!-- -->", "");
/** A hidden field's value on a page, as the form would send it. */
const fieldOn = (html: string, name: string) =>
  html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1] ?? null;
const formsOn = (html: string) =>
  [...html.matchAll(/data-action="([A-Za-z]+)"/g)].map((match) => match[1]);

let manager: TestUser;
let managerBrowser: Browser;
/** Signed in when the file starts and used for nothing else, so its code ages untouched. */
let agedBrowser: Browser;
let startedAt: number;
let rootId: string;

async function newPerson(label: string, managedBy = fixtureManager) {
  const employeeNumber = `AC-${unique().toUpperCase()}`;
  const { personId } = await ensurePersonCommand(stores, {
    employeeNumber,
    email: `access.${label}.${unique()}@example.com`,
    given: "Access",
    family: `Fixture${label}`,
    title: "Analyst",
    department: "EXE",
    location: "DUB",
    manager: managedBy,
  });
  return { personId, employeeNumber };
}

async function personOf(user: TestUser): Promise<string> {
  const person = await stores.provisioner.findPerson({ workEmail: user.email });
  if (!person) throw new Error("The account's person is missing.");
  return person.personId;
}

/** A page as the member who manages people sees it. */
async function pageOf(path: string): Promise<string> {
  const page = await managerBrowser.get(path);
  expect(page.status, path).toBe(200);
  return page.body;
}

/** When the member who manages people last entered a code: signing in counts. */
let codedAt: number;

/**
 * A new code for the member who manages people when the last one is near the five-minute window,
 * so a change is never refused for its age. Each new code waits for the next 30-second step, so it
 * is entered only when needed.
 */
async function freshCode(page: string) {
  if (Date.now() - codedAt < (freshSeconds - 100) * 1000) return;
  await passFreshChallenge(managerBrowser, enrolledFactorOf(manager), {
    challenge: freshChallengePath(page),
    returnTo: page,
  });
  codedAt = Date.now();
}

/** Posts a change from its page after a new code, and expects it saved. */
async function change(action: string, page: string, fields: Record<string, string>) {
  await freshCode(page);
  const posted = await post(managerBrowser, action, page, fields);
  expect(posted.kind, `${action}: ${JSON.stringify(posted.result)}`).toBe("ok");
  return posted;
}

const accountFields = (html: string, id: string) => ({
  id,
  accountId: fieldOn(html, "accountId")!,
  version: fieldOn(html, "version")!,
});

beforeAll(async () => {
  startedAt = Date.now();
  manager = await seedHrAccount("people-access", true);
  managerBrowser = await signedInBrowser(manager);
  codedAt = Date.now();
  agedBrowser = await signedInBrowser(manager);
  const root = await stores.provisioner.findPerson({ employeeNumber: fixtureManager });
  if (!root) throw new Error("The seeded root is missing.");
  rootId = root.personId;
}, 180_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

// A new code can wait for the next 30-second step, so these allow more than the default time.
describe("a member who manages people", { timeout: 120_000 }, () => {
  it("invites a person, changes the role both ways, then disables and enables the account", async () => {
    const { personId } = await newPerson("invite");
    const page = `/admin/people/${personId}/account`;
    expect(formsOn(await pageOf(page))).toEqual(["invite"]);

    await change("inviteAction", page, { id: personId, role: "employee" });
    let html = await pageOf(page);
    expect(formsOn(html)).toEqual(["setRole", "disable"]);
    expect(html).toContain("<dt>Role</dt><dd>Employee</dd>");
    trackUser(fieldOn(html, "accountId")!, "never-signed-in");

    for (const role of ["manager", "employee"]) {
      await change("setRoleAction", page, { ...accountFields(html, personId), role });
      html = await pageOf(page);
      const word = role === "manager" ? "Manager" : "Employee";
      expect(html).toContain(`<dt>Role</dt><dd>${word}</dd>`);
    }

    await change("disableAction", page, accountFields(html, personId));
    html = await pageOf(page);
    expect(formsOn(html)).toEqual(["enable"]);
    await change("enableAction", page, accountFields(html, personId));
    expect(formsOn(await pageOf(page))).toEqual(["setRole", "disable"]);
  });

  it("demotes an hr member to manager, and a forged role of hr is refused", async () => {
    const member = await seedHrAccount("people-access-demoted", false);
    const personId = await personOf(member);
    const page = `/admin/people/${personId}/account`;
    const html = await pageOf(page);
    expect(html).not.toContain('value="hr"');

    await freshCode(page);
    const forged = await post(managerBrowser, "setRoleAction", page, {
      ...accountFields(html, personId),
      role: "hr",
    });
    expect(forged.status).toBe(200);
    expect(forged.kind, JSON.stringify(forged.result)).toBe("invalid");
    expect(forged.result!.field).toBe("role");

    await change("setRoleAction", page, { ...accountFields(html, personId), role: "manager" });
    expect(await pageOf(page)).toContain("<dt>Role</dt><dd>Manager</dd>");
  });

  it("moves a report to a manager, then records the manager's leaving and returns them", async () => {
    const leaverUser = await createTestUser("manager", "people-access-leaver");
    const leaverId = await personOf(leaverUser);
    const { personId: reportId } = await newPerson("report");

    const reportPage = `/admin/people/${reportId}/status`;
    let html = await pageOf(`${reportPage}?manager=${leaverId}`);
    expect(formsOn(html)).toEqual(["changeManager", "terminate"]);
    await change("changeManagerAction", reportPage, {
      id: reportId,
      version: fieldOn(html, "version")!,
      managerId: leaverId,
    });
    expect(visibleText(await pageOf(`/admin/people/${reportId}`))).toContain(
      "people-access-leaver",
    );

    const page = `/admin/people/${leaverId}/status`;
    html = await pageOf(page);
    expect(formsOn(html)).toEqual(["terminate"]);
    const leftOn = new Date().toISOString().slice(0, 10);
    const terminate = { id: leaverId, version: fieldOn(html, "version")!, leftOn };

    await freshCode(page);
    const asked = await post(managerBrowser, "terminateAction", page, terminate);
    expect(asked.kind, JSON.stringify(asked.result)).toBe("needs_reassignment");

    html = await pageOf(`${page}?reassignTo=${rootId}`);
    expect(fieldOn(html, "reassignTo")).toBe(rootId);
    await change("terminateAction", page, { ...terminate, reassignTo: rootId });
    expect(visibleText(await pageOf(`/admin/people/${reportId}`))).not.toContain(
      "people-access-leaver",
    );
    // The leaver's account is disabled with them, and enabling is offered on the account page.
    expect(formsOn(await pageOf(`/admin/people/${leaverId}/account`))).toEqual(["enable"]);

    html = await pageOf(page);
    expect(formsOn(html)).toEqual([]);
    expect(visibleText(html)).toContain("Choose their manager on return");
    html = await pageOf(`${page}?manager=${rootId}`);
    expect(formsOn(html)).toEqual(["returnPerson"]);
    await change("returnPersonAction", page, {
      id: leaverId,
      version: fieldOn(html, "version")!,
      status: "active",
      managerId: rootId,
    });
    expect(formsOn(await pageOf(page))).toEqual(["terminate"]);
  });

  it("is offered nothing on their own account, and a forged change to it is refused", async () => {
    const personId = await personOf(manager);
    const page = `/admin/people/${personId}/account`;
    const html = await pageOf(page);
    expect(formsOn(html)).toEqual([]);
    expect(visibleText(html)).toContain("You cannot change your own account here.");

    await freshCode(page);
    const forged = await post(managerBrowser, "disableAction", page, {
      id: personId,
      accountId: manager.userId,
      version: "1",
    });
    expect(forged.status).toBe(200);
    expect(forged.kind, JSON.stringify(forged.result)).toBe("self_change");
  });
});

describe("callers who may not change people", () => {
  let targetId: string;
  beforeAll(async () => {
    targetId = (await newPerson("target")).personId;
  });

  const refusedPost = async (browser: Browser, options?: Parameters<typeof post>[4]) => {
    const page = `/admin/people/${targetId}/status`;
    return post(
      browser,
      "terminateAction",
      page,
      {
        id: targetId,
        version: "1",
        leftOn: new Date().toISOString().slice(0, 10),
      },
      options,
    );
  };

  it("an HR member without people.manage sees no form, and its post is forbidden", async () => {
    const browser = await signedInBrowser(await seedHrAccount("people-access-plain", false));
    for (const path of ["account", "status"]) {
      const page = await browser.get(`/admin/people/${targetId}/${path}`);
      expect(page.status, path).toBe(200);
      expect(page.body, path).not.toContain("data-action=");
      expect(visibleText(page.body), path).toContain("people.manage permission");
    }
    const posted = await refusedPost(browser);
    expect(posted.status).toBe(200);
    expect(posted.kind, JSON.stringify(posted.result)).toBe("forbidden");
  });

  it.each([
    ["an employee", async () => signedInBrowser(await createTestUser("employee", "people-access"))],
    ["a manager", async () => signedInBrowser(await createTestUser("manager", "people-access"))],
    [
      "a disabled HR member",
      async () => {
        const member = await seedHrAccount("people-access-disabled", true);
        const browser = await signedInBrowser(member);
        await disableMembershipOnly(member);
        return browser;
      },
    ],
  ])("%s is sent away from both pages, and its post is forbidden", async (_case, open) => {
    const browser = await open();
    for (const path of ["account", "status"]) {
      const page = await browser.get(`/admin/people/${targetId}/${path}`);
      expect(page.status, path).toBe(307);
      expect(page.location, path).toBe("/access-denied");
      expect(page.body, path).not.toContain("data-action=");
    }
    const posted = await refusedPost(browser);
    expect(posted.status).toBe(200);
    expect(posted.kind, JSON.stringify(posted.result)).toBe("forbidden");
  });

  it.each([
    ["no Origin", { origin: null }],
    ["a cross-site fetch", { site: "cross-site" }],
  ])("a post with %s is refused by the action's own check", async (_case, options) => {
    const posted = await refusedPost(managerBrowser, options);
    expect(posted.status).toBe(200);
    expect(posted.kind, JSON.stringify(posted.result)).toBe("forbidden");
    expect(formsOn(await pageOf(`/admin/people/${targetId}/status`))).toEqual(["terminate"]);
  });

  it("a post with a foreign Origin is refused by Next.js before the action runs", async () => {
    const refusals = () =>
      readFileSync(serverLogPath, "utf8").split("Invalid Server Actions request").length - 1;
    const before = refusals();
    const posted = await refusedPost(managerBrowser, { origin: "https://elsewhere.example.com" });
    expect(posted.kind).toBeNull();
    expect(posted.status).toBe(500);
    // Only this refusal explains the error: an action that failed would answer 200 with a result.
    await expect.poll(refusals).toBe(before + 1);
    expect(formsOn(await pageOf(`/admin/people/${targetId}/status`))).toEqual(["terminate"]);
  });
});

describe("a code older than the change allows", () => {
  it(
    "is asked for again, and the same change then goes through; enabling allows only a minute",
    { timeout: (freshSeconds + enableSeconds + 180) * 1000 },
    async () => {
      const { personId } = await newPerson("aged");
      const page = `/admin/people/${personId}/status`;
      const waitMs = startedAt + (freshSeconds + 5) * 1000 - Date.now();
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

      const html = await pageOf(`${page}?manager=${rootId}`);
      const fields = { id: personId, version: fieldOn(html, "version")!, managerId: rootId };
      const refused = await post(agedBrowser, "changeManagerAction", page, fields);
      expect(refused.status).toBe(200);
      expect(refused.kind, JSON.stringify(refused.result)).toBe("reauthenticate");
      // Back to the status page the change was made from, not the person page.
      expect(refused.result!.to).toBe(freshChallengePath(page));
      expect(fieldOn(await pageOf(page), "version")).toBe(fields.version);

      await passFreshChallenge(agedBrowser, enrolledFactorOf(manager), {
        challenge: freshChallengePath(page),
        returnTo: page,
      });
      const saved = await post(agedBrowser, "changeManagerAction", page, fields);
      expect(saved.kind, JSON.stringify(saved.result)).toBe("ok");

      // Enabling allows a code no older than a minute, though the other changes allow five.
      const invited = await newPerson("aged-enable");
      const account = `/admin/people/${invited.personId}/account`;
      await change("inviteAction", account, { id: invited.personId, role: "employee" });
      let accountHtml = await pageOf(account);
      trackUser(fieldOn(accountHtml, "accountId")!, "never-signed-in");
      await change("disableAction", account, accountFields(accountHtml, invited.personId));
      accountHtml = await pageOf(account);
      // The code change() just entered is waited past the minute, well within the five.
      await new Promise((resolve) => setTimeout(resolve, (enableSeconds + 5) * 1000));
      const enable = await post(
        managerBrowser,
        "enableAction",
        account,
        accountFields(accountHtml, invited.personId),
      );
      expect(enable.kind, JSON.stringify(enable.result)).toBe("reauthenticate");
      expect(enable.result!.to).toBe(freshChallengePath(account));
      expect(formsOn(await pageOf(account))).toEqual(["enable"]);
    },
  );
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
