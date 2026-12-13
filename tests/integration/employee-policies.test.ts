import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { freshChallengePath } from "@/lib/auth/two-factor";

import { passFreshChallenge } from "./factor-trust";
import {
  appUrl,
  Browser,
  createTestUser,
  deleteTestUsers,
  enrolledFactorOf,
  expectNoCredentialLeaks,
  seedHrAccount,
  signedInBrowser,
  type TestUser,
} from "./support";

/*
 * The employee policy pages over HTTP: an HR member publishes a policy through its own pages'
 * actions, and members read only the published text, on the very next request after each
 * publish. Drafts, unpublished policies and change notes never reach them.
 */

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

let hr: TestUser;
let hrBrowser: Browser;
let employeeBrowser: Browser;
let managerBrowser: Browser;
/** When the HR member last entered a code: signing in counts. */
let codedAt: number;

async function pageOf(path: string, browser = hrBrowser): Promise<string> {
  const page = await browser.get(path);
  expect(page.status, path).toBe(200);
  return page.body;
}

/** A new code when the last one is near the publish window, so a publish is never refused. */
async function freshCode(page: string) {
  if (Date.now() - codedAt < (freshSeconds - 100) * 1000) return;
  await passFreshChallenge(hrBrowser, enrolledFactorOf(hr), {
    challenge: freshChallengePath(page),
    returnTo: page,
  });
  codedAt = Date.now();
}

async function saved(action: string, page: string, fields: Record<string, string>) {
  const result = await post(hrBrowser, action, page, fields);
  expect(result.status).toBe(200);
  expect(result.kind, `${action}: ${JSON.stringify(result.result)}`).toBe("ok");
  return result.result!;
}

type DraftSection = { sectionId?: string; heading: string; body: string };

/** Saves a draft from the policy's HR page, starting from what the editor holds. */
async function saveDraft(
  id: string,
  title: string,
  sections: (held: DraftSection[]) => DraftSection[],
) {
  const page = `/admin/policies/${id}`;
  const html = await pageOf(page);
  const held = JSON.parse(fieldOn(html, "sections") ?? "[]") as DraftSection[];
  await saved("savePolicyDraftAction", page, {
    id,
    version: fieldOn(html, "version")!,
    title,
    sections: JSON.stringify(sections(held)),
  });
}

async function publish(id: string, changeNote: string) {
  const page = `/admin/policies/${id}`;
  await freshCode(page);
  const html = await pageOf(page);
  await saved("publishPolicyAction", page, { id, version: fieldOn(html, "version")!, changeNote });
}

async function newPolicy(label: string) {
  const slug = `${label}-${unique()}`;
  const created = await saved("createPolicyAction", "/admin/policies/new", {
    slug,
    title: `Readers ${label}`,
  });
  return { id: String(created.policyId), slug };
}

const anchorsOn = (html: string) =>
  [...html.matchAll(/<h2 id="(s-[^"]+)"/g)].map((match) => match[1]);

beforeAll(async () => {
  hr = await seedHrAccount("readers-hr", false);
  hrBrowser = await signedInBrowser(hr);
  codedAt = Date.now();
  employeeBrowser = await signedInBrowser(await createTestUser("employee", "readers"));
  managerBrowser = await signedInBrowser(await createTestUser("manager", "readers"));
}, 180_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

// A new code can wait for the next 30-second step, so these allow more than the default time.
describe("members reading policies", { timeout: 120_000 }, () => {
  it("read only the published version, and the next publish on the next request", async () => {
    const { id, slug } = await newPolicy("leave");
    const path = `/policies/${slug}`;
    await saveDraft(id, "Readers leave", () => [
      { heading: "Allowance", body: "Twenty days a year." },
      { heading: "Booking", body: "Ask two weeks ahead." },
    ]);
    // A policy that was never published is not found, and is not listed.
    expect((await employeeBrowser.get(path)).status).toBe(404);
    expect(await pageOf("/policies", employeeBrowser)).not.toContain(path);

    await publish(id, "First issue for HR eyes");
    let firstAnchors: string[] = [];
    for (const browser of [employeeBrowser, managerBrowser]) {
      const html = visibleText(await pageOf(path, browser));
      expect(html).toContain("Version 1, published");
      expect(html).toContain("Twenty days a year.");
      expect(html).not.toContain("First issue for HR eyes");
      firstAnchors = anchorsOn(html);
      expect(firstAnchors).toHaveLength(2);
      expect(await pageOf("/policies", browser)).toContain(`href="${path}"`);
    }

    // A new draft changes nothing readers see.
    await saveDraft(id, "Readers leave", (held) => [
      { ...held[0]!, body: "Twenty-five days a year." },
      held[1]!,
      { heading: "Carry over", body: "Up to five days." },
    ]);
    let html = visibleText(await pageOf(path, employeeBrowser));
    expect(html).toContain("Twenty days a year.");
    expect(html).not.toContain("Twenty-five days a year.");
    expect(html).not.toContain("Carry over");

    await publish(id, "Second issue for HR eyes");
    html = visibleText(await pageOf(path, employeeBrowser));
    expect(html).toContain("Version 2, published");
    expect(html).toContain("Twenty-five days a year.");
    expect(html).not.toContain("Twenty days a year.");
    expect(html).not.toContain("Second issue for HR eyes");
    // The kept sections keep their anchors, so links to them still lead there.
    expect(anchorsOn(html).slice(0, 2)).toEqual(firstAnchors);
    expect(anchorsOn(html)).toHaveLength(3);
  });

  it("are not told of an unknown or malformed address", async () => {
    for (const path of [`/policies/missing-${unique()}`, "/policies/Not%20A%20Slug"]) {
      const page = await employeeBrowser.get(path);
      expect(page.status, path).toBe(404);
    }
  });

  it("must be signed in, and come back to the policy they asked for", async () => {
    const page = await new Browser().get("/policies/annual-leave");
    expect(page.status).toBe(307);
    expect(page.location).toBe(`/login?${new URLSearchParams({ next: "/policies/annual-leave" })}`);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
