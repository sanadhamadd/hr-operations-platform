import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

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
  type TestUser,
} from "./support";

/*
 * The HR policy pages over HTTP: an HR member creates a policy, writes and saves its draft, and
 * publishes it behind a recent code; every other caller is refused before anything is written.
 * Each action is posted as the browser's form would post it, to the built application.
 */

const serverLogPath = inject("serverLogPath");
const unique = () => randomUUID().slice(0, 8);
/** Publishing allows a code no older than five minutes. */
const freshSeconds = 300;

/** The built application's id for each policy action, by its exported name. */
const actionIds = (() => {
  const manifest = JSON.parse(
    readFileSync(join(process.cwd(), ".next/server/server-reference-manifest.json"), "utf8"),
  ) as { node: Record<string, { filename?: string; exportedName?: string }> };
  const ids = new Map<string, string>();
  for (const [id, entry] of Object.entries(manifest.node)) {
    if (entry.filename === "src/app/admin/policies/actions.ts" && entry.exportedName) {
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
const unescape = (value: string) =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");
/** A hidden field's value on a page, as the form would send it. */
const fieldOn = (html: string, name: string) => {
  const raw = html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1];
  return raw === undefined ? null : unescape(raw);
};
const formsOn = (html: string) =>
  [...html.matchAll(/data-action="([A-Za-z]+)"/g)].map((match) => match[1]);

let member: TestUser;
let memberBrowser: Browser;
/** Signed in when the file starts and used for nothing else, so its code ages untouched. */
let agedBrowser: Browser;
let startedAt: number;
/** When the member last entered a code: signing in counts. */
let codedAt: number;

/** A page as the HR member sees it. */
async function pageOf(path: string, browser = memberBrowser): Promise<string> {
  const page = await browser.get(path);
  expect(page.status, path).toBe(200);
  return page.body;
}

/** A new code when the last one is near the publish window, so a publish is never refused. */
async function freshCode(page: string) {
  if (Date.now() - codedAt < (freshSeconds - 100) * 1000) return;
  await passFreshChallenge(memberBrowser, enrolledFactorOf(member), {
    challenge: freshChallengePath(page),
    returnTo: page,
  });
  codedAt = Date.now();
}

async function saved(posted: Promise<Posted>, action: string) {
  const result = await posted;
  expect(result.status).toBe(200);
  expect(result.kind, `${action}: ${JSON.stringify(result.result)}`).toBe("ok");
  return result.result!;
}

/** A new policy with a saved draft of two sections; returns its id and page. */
async function draftedPolicy(label: string) {
  const slug = `${label}-${unique()}`;
  const created = await saved(
    post(memberBrowser, "createPolicyAction", "/admin/policies/new", {
      slug,
      title: `Policy ${label}`,
    }),
    "create",
  );
  const id = String(created.policyId);
  const page = `/admin/policies/${id}`;
  const html = await pageOf(page);
  await saved(
    post(memberBrowser, "savePolicyDraftAction", page, {
      id,
      version: fieldOn(html, "version")!,
      title: `Policy ${label}`,
      sections: JSON.stringify([
        { heading: "Who this covers", body: "Every employee." },
        { heading: "How to ask", body: "Two weeks ahead." },
      ]),
    }),
    "save",
  );
  return { id, page, slug };
}

beforeAll(async () => {
  startedAt = Date.now();
  member = await seedHrAccount("policies", false);
  memberBrowser = await signedInBrowser(member);
  codedAt = Date.now();
  agedBrowser = await signedInBrowser(member);
}, 180_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

// A new code can wait for the next 30-second step, so these allow more than the default time.
describe("an HR member", { timeout: 120_000 }, () => {
  it("creates a policy, saves its draft and publishes it; the list shows version 1", async () => {
    expect(visibleText(await pageOf("/admin/policies"))).toContain("New policy");
    expect(formsOn(await pageOf("/admin/policies/new"))).toEqual(["createPolicy"]);
    const { id, page } = await draftedPolicy("publish");

    let html = await pageOf(page);
    expect(formsOn(html)).toEqual(["savePolicyDraft", "publishPolicy", "discardPolicyDraft"]);
    await freshCode(page);
    await saved(
      post(memberBrowser, "publishPolicyAction", page, {
        id,
        version: fieldOn(html, "version")!,
        changeNote: "First issue",
      }),
      "publish",
    );

    const list = visibleText(await pageOf("/admin/policies"));
    expect(list).toContain("Policy publish");
    expect(list).toContain("Version 1");
    expect(visibleText(await pageOf(`${page}/history`))).toContain("First issue");
    html = await pageOf(`${page}?published=1`);
    expect(visibleText(html)).toContain("Published.");
  });

  it("starts the next draft from the published text and leaves version 1 until it publishes", async () => {
    const { id, page } = await draftedPolicy("redraft");
    let html = await pageOf(page);
    await freshCode(page);
    await saved(
      post(memberBrowser, "publishPolicyAction", page, {
        id,
        version: fieldOn(html, "version")!,
        changeNote: "First issue",
      }),
      "publish",
    );

    html = await pageOf(page);
    expect(formsOn(html)).toEqual(["savePolicyDraft"]);
    expect(visibleText(html)).toContain("Start a draft");
    const published = JSON.parse(fieldOn(html, "sections")!) as {
      sectionId: string;
      heading: string;
      body: string;
    }[];
    expect(published.map((section) => section.heading)).toEqual(["Who this covers", "How to ask"]);
    for (const section of published) expect(section.sectionId).toMatch(/^[0-9a-f]{16}$/);

    const edited = [{ ...published[0], body: "Every employee and contractor." }, published[1]];
    await saved(
      post(memberBrowser, "savePolicyDraftAction", page, {
        id,
        version: fieldOn(html, "version")!,
        title: "Policy redraft",
        sections: JSON.stringify(edited),
      }),
      "save",
    );
    html = await pageOf(page);
    expect(JSON.parse(fieldOn(html, "sections")!)).toEqual(edited);
    expect(visibleText(html)).toContain("Version 1 published");
    expect(visibleText(await pageOf("/admin/policies"))).toContain("Draft waiting");
    // One row in the history table; the page's payload repeats the text, so the cells are counted.
    const history = visibleText(await pageOf(`${page}/history`));
    expect(history.match(/<td>First issue<\/td>/g)).toHaveLength(1);
  });

  it("is told of a conflict when the draft changed since the page was opened", async () => {
    const { id, page } = await draftedPolicy("stale");
    const html = await pageOf(page);
    const version = fieldOn(html, "version")!;
    const fields = {
      id,
      version,
      title: "Policy stale",
      sections: JSON.stringify([{ heading: "One", body: "Text." }]),
    };
    await saved(post(memberBrowser, "savePolicyDraftAction", page, fields), "first save");
    const stale = await post(memberBrowser, "savePolicyDraftAction", page, fields);
    expect(stale.status).toBe(200);
    expect(stale.kind, JSON.stringify(stale.result)).toBe("conflict");
  });

  it("is refused a slug that is not an address, and a draft that is not sections", async () => {
    const slug = await post(memberBrowser, "createPolicyAction", "/admin/policies/new", {
      slug: "Not An Address",
      title: "Bad",
    });
    expect(slug.status).toBe(200);
    expect(slug.kind).toBe("invalid");
    const { id, page } = await draftedPolicy("invalid");
    const sections = await post(memberBrowser, "savePolicyDraftAction", page, {
      id,
      version: fieldOn(await pageOf(page), "version")!,
      title: "Policy invalid",
      sections: "[{",
    });
    expect(sections.status).toBe(200);
    expect(sections.result).toMatchObject({ kind: "invalid", field: "sections" });
  });

  it("discards a draft", async () => {
    const { id, page } = await draftedPolicy("discard");
    await saved(
      post(memberBrowser, "discardPolicyDraftAction", page, {
        id,
        version: fieldOn(await pageOf(page), "version")!,
      }),
      "discard",
    );
    const html = await pageOf(page);
    expect(formsOn(html)).toEqual(["savePolicyDraft"]);
    expect(visibleText(html)).toContain("Not published yet.");
  });
});

describe("callers who may not change policies", () => {
  let target: { id: string; page: string };
  beforeAll(async () => {
    target = await draftedPolicy("target");
  }, 60_000);

  const everyAction = () =>
    [
      ["createPolicyAction", "/admin/policies/new", { slug: `refused-${unique()}`, title: "No" }],
      [
        "savePolicyDraftAction",
        target.page,
        { id: target.id, version: "2", title: "No", sections: "[]" },
      ],
      ["publishPolicyAction", target.page, { id: target.id, version: "2", changeNote: "No" }],
      ["discardPolicyDraftAction", target.page, { id: target.id, version: "2" }],
    ] as const;

  /** The target's draft, still at version 2 with the text it was saved with. */
  const unchanged = async () => {
    const html = visibleText(await pageOf(target.page));
    expect(fieldOn(html, "version")).toBe("2");
    expect(html).toContain("Every employee.");
    expect(html).toContain("Two weeks ahead.");
    expect(formsOn(html)).toEqual(["savePolicyDraft", "publishPolicy", "discardPolicyDraft"]);
  };

  it.each([
    ["an employee", async () => signedInBrowser(await createTestUser("employee", "policies"))],
    ["a manager", async () => signedInBrowser(await createTestUser("manager", "policies"))],
    [
      "a disabled HR member",
      async () => {
        const disabled = await seedHrAccount("policies-disabled", false);
        const browser = await signedInBrowser(disabled);
        await disableMembershipOnly(disabled);
        return browser;
      },
    ],
  ])("%s is sent away from every page, and every post is forbidden", async (_case, open) => {
    const browser = await open();
    for (const path of ["/admin/policies", "/admin/policies/new", target.page]) {
      const page = await browser.get(path);
      expect(page.status, path).toBe(307);
      expect(page.location, path).toBe("/access-denied");
      expect(page.body, path).not.toContain("data-action=");
    }
    for (const [action, page, fields] of everyAction()) {
      const posted = await post(browser, action, page, { ...fields });
      expect(posted.status, action).toBe(200);
      expect(posted.kind, `${action}: ${JSON.stringify(posted.result)}`).toBe("forbidden");
    }
    await unchanged();
  });

  it.each([
    ["no Origin", { origin: null }],
    ["a cross-site fetch", { site: "cross-site" }],
  ])("a post with %s is refused by the action's own check", async (_case, options) => {
    for (const [action, page, fields] of everyAction()) {
      const posted = await post(memberBrowser, action, page, { ...fields }, options);
      expect(posted.status, action).toBe(200);
      expect(posted.kind, action).toBe("forbidden");
    }
    await unchanged();
  });

  it("a post with a foreign Origin is refused by Next.js before the action runs", async () => {
    const refusals = () =>
      readFileSync(serverLogPath, "utf8").split("Invalid Server Actions request").length - 1;
    const before = refusals();
    const posted = await post(
      memberBrowser,
      "discardPolicyDraftAction",
      target.page,
      { id: target.id, version: "2" },
      { origin: "https://elsewhere.example.com" },
    );
    expect(posted.kind).toBeNull();
    expect(posted.status).toBe(500);
    await expect.poll(refusals).toBe(before + 1);
    await unchanged();
  });
});

describe("a code older than publishing allows", () => {
  it(
    "is asked for again, returning to the policy, and the same publish then goes through",
    { timeout: (freshSeconds + 180) * 1000 },
    async () => {
      const { id, page } = await draftedPolicy("aged");
      const waitMs = startedAt + (freshSeconds + 5) * 1000 - Date.now();
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

      const html = await pageOf(page, agedBrowser);
      const fields = { id, version: fieldOn(html, "version")!, changeNote: "Aged publish" };
      const refused = await post(agedBrowser, "publishPolicyAction", page, fields);
      expect(refused.status).toBe(200);
      expect(refused.kind, JSON.stringify(refused.result)).toBe("reauthenticate");
      expect(refused.result!.to).toBe(freshChallengePath(page));
      expect(formsOn(await pageOf(page, agedBrowser))).toContain("publishPolicy");

      await passFreshChallenge(agedBrowser, enrolledFactorOf(member), {
        challenge: freshChallengePath(page),
        returnTo: page,
      });
      const published = await post(agedBrowser, "publishPolicyAction", page, fields);
      expect(published.kind, JSON.stringify(published.result)).toBe("ok");
      expect(visibleText(await pageOf(`${page}/history`))).toContain("Aged publish");
    },
  );
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
