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
 * The employee FAQ page over HTTP. An HR member publishes a policy and writes FAQs through the
 * HR pages' own actions; members then read only the FAQs for their audiences, with links that
 * land on the policy's section anchors, and an HR change shows on their next request.
 */

const unique = () => randomUUID().slice(0, 8);
/** Every FAQ change allows a code no older than five minutes. */
const freshSeconds = 300;

/** The built application's id for each FAQ and policy action, by its exported name. */
const actionIds = (() => {
  const manifest = JSON.parse(
    readFileSync(join(process.cwd(), ".next/server/server-reference-manifest.json"), "utf8"),
  ) as { node: Record<string, { filename?: string; exportedName?: string }> };
  const ids = new Map<string, string>();
  const files = ["src/app/admin/faq/actions.ts", "src/app/admin/policies/actions.ts"];
  for (const [id, entry] of Object.entries(manifest.node)) {
    if (entry.filename && files.includes(entry.filename) && entry.exportedName) {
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
let codedAt: number;
async function pageOf(path: string, browser = hrBrowser): Promise<string> {
  const page = await browser.get(path);
  expect(page.status, path).toBe(200);
  return visibleText(page.body);
}

async function freshCode(page: string) {
  if (Date.now() - codedAt < (freshSeconds - 100) * 1000) return;
  await passFreshChallenge(hrBrowser, enrolledFactorOf(hr), {
    challenge: freshChallengePath(page),
    returnTo: page,
  });
  codedAt = Date.now();
}

async function change(action: string, page: string, fields: Record<string, string>) {
  await freshCode(page);
  const posted = await post(hrBrowser, action, page, fields);
  expect(posted.status).toBe(200);
  expect(posted.kind, `${action}: ${JSON.stringify(posted.result)}`).toBe("ok");
  return posted.result!;
}

/** A policy published with the sections given; returns its address and section ids. */
async function publishedPolicy(headings: readonly string[]) {
  const slug = `faq-readers-${unique()}`;
  const created = await change("createPolicyAction", "/admin/policies/new", {
    slug,
    title: `Readers policy ${unique()}`,
  });
  const id = String(created.policyId);
  const page = `/admin/policies/${id}`;
  await change("savePolicyDraftAction", page, {
    id,
    version: fieldOn(await pageOf(page), "version")!,
    title: `Readers policy ${id.slice(-6)}`,
    sections: JSON.stringify(headings.map((heading) => ({ heading, body: `${heading} text.` }))),
  });
  await change("publishPolicyAction", page, {
    id,
    version: fieldOn(await pageOf(page), "version")!,
    changeNote: "First issue",
  });
  const html = await pageOf(`/policies/${slug}`, employeeBrowser);
  const sectionIds = [...html.matchAll(/<h2 id="s-([0-9a-f]{16})"/g)].map((match) => match[1]!);
  expect(sectionIds).toHaveLength(headings.length);
  return { id, slug, sectionIds };
}

/** An FAQ for the audiences given, with the links given; returns its id and question. */
async function newFaq(
  label: string,
  audiences: string[],
  linkedSections: { policyId: string; sectionId: string }[] = [],
) {
  const question = `Readers question ${label} ${unique()}`;
  const created = await change("createFaqAction", "/admin/faq/new", {
    question,
    answer: `The answer for ${label}.`,
    audiences: JSON.stringify(audiences),
    phrasings: JSON.stringify([]),
    linkedSections: JSON.stringify(linkedSections),
  });
  return { id: String(created.faqId), question };
}

let ownDepartment: string;
let otherDepartment: string;

beforeAll(async () => {
  hr = await seedHrAccount("faq-readers", false);
  hrBrowser = await signedInBrowser(hr);
  codedAt = Date.now();
  employeeBrowser = await signedInBrowser(await createTestUser("employee", "faq-readers"));
  managerBrowser = await signedInBrowser(await createTestUser("manager", "faq-readers"));
  // The department filter on HR's people page names every department by id. Every fixture
  // person is placed in the Executive office.
  const options = [
    ...(await pageOf("/admin/people")).matchAll(
      /<option value="([0-9a-f]{24})">([^<]+)<\/option>/g,
    ),
  ];
  ownDepartment = options.find((option) => option[2] === "Executive office")![1]!;
  otherDepartment = options.find((option) => option[2] !== "Executive office")![1]!;
}, 180_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

// A new code can wait for the next 30-second step, so these allow more than the default time.
describe("members reading the FAQ", { timeout: 180_000 }, () => {
  it("see only their audiences' FAQs, linked to the policy's section anchors", async () => {
    const policy = await publishedPolicy(["Booking", "Carry-over"]);
    const link = { policyId: policy.id, sectionId: policy.sectionIds[1]! };
    const forAll = await newFaq("all", ["all"], [link]);
    const forManagers = await newFaq("managers", ["managers"]);
    const forHr = await newFaq("hr", ["hr"]);
    const forOwn = await newFaq("own", [ownDepartment]);
    const forOther = await newFaq("other", [otherDepartment]);

    const employee = await pageOf("/faq", employeeBrowser);
    for (const shown of [forAll, forOwn]) expect(employee).toContain(shown.question);
    for (const hidden of [forManagers, forHr, forOther]) {
      expect(employee).not.toContain(hidden.question);
    }
    const manager = await pageOf("/faq", managerBrowser);
    for (const shown of [forAll, forOwn, forManagers]) expect(manager).toContain(shown.question);
    for (const hidden of [forHr, forOther]) expect(manager).not.toContain(hidden.question);

    const href = `/policies/${policy.slug}#s-${link.sectionId}`;
    expect(employee).toContain(`href="${href}"`);
    expect(await pageOf(`/policies/${policy.slug}`, employeeBrowser)).toContain(
      `<h2 id="s-${link.sectionId}">Carry-over</h2>`,
    );

    for (const hidden of [forHr, forOther]) {
      expect((await employeeBrowser.get(`/faq/${hidden.id}`)).status).toBe(404);
    }
    const own = await pageOf(`/faq/${forAll.id}`, employeeBrowser);
    expect(own).toContain(`<h1>${forAll.question}</h1>`);
    expect(own).toContain(`href="${href}"`);
  });

  it("see an HR edit on their next request", async () => {
    const faq = await newFaq("edited", ["all"]);
    expect(await pageOf("/faq", employeeBrowser)).toContain("The answer for edited.");
    const page = `/admin/faq/${faq.id}`;
    const editor = await hrBrowser.get(page);
    await change("editFaqAction", page, {
      id: faq.id,
      version: fieldOn(editor.body, "version")!,
      question: faq.question,
      answer: "A clearer answer.",
      audiences: JSON.stringify(["all"]),
      phrasings: JSON.stringify([]),
      linkedSections: JSON.stringify([]),
      reason: "Clearer",
    });
    const after = await pageOf("/faq", employeeBrowser);
    expect(after).toContain("A clearer answer.");
    expect(after).not.toContain("The answer for edited.");
  });

  it("are sent once from a merged FAQ to the one it was merged into", async () => {
    const survivor = await newFaq("survivor", ["all"]);
    const merged = await newFaq("merged", ["all"]);
    const mergePage = `/admin/faq/${merged.id}/merge`;
    const compare = await pageOf(`${mergePage}?into=${survivor.id}`);
    await change("mergeFaqAction", mergePage, {
      id: merged.id,
      version: fieldOn(compare, "version")!,
      into: survivor.id,
      intoVersion: fieldOn(compare, "intoVersion")!,
      reason: "Same question",
    });

    const first = await employeeBrowser.get(`/faq/${merged.id}`);
    expect(first.status).toBe(307);
    expect(new URL(first.location!, appUrl).pathname).toBe(`/faq/${survivor.id}`);
    expect(await pageOf(`/faq/${survivor.id}`, employeeBrowser)).toContain(
      `<h1>${survivor.question}</h1>`,
    );
    expect(await pageOf("/faq", employeeBrowser)).not.toContain(merged.question);
  });

  it("are not told of an unknown or malformed id", async () => {
    for (const path of [
      `/faq/${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      "/faq/not-an-id",
    ]) {
      expect((await employeeBrowser.get(path)).status, path).toBe(404);
    }
  });

  it("must be signed in, and come back to the FAQ afterwards", async () => {
    const page = await new Browser().get("/faq");
    expect(page.status).toBe(307);
    expect(page.location).toBe(`/login?${new URLSearchParams({ next: "/faq" })}`);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
