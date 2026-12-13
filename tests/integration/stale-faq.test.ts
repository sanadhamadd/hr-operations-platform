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
 * FAQs that go stale over HTTP: the policy page names, before publishing, the FAQs linked to a
 * section the draft changes; publishing marks exactly those for review; confirming one, behind a
 * recent code, makes it active again. Every other caller is refused before anything is written,
 * and HR reads any past version of a policy as it was published.
 */

const unique = () => randomUUID().slice(0, 8);
/** Confirming a review allows a code no older than five minutes, as every FAQ change does. */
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

/** Posts an action as useActionState does, to the page the form is on. */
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
const fieldOn = (html: string, name: string) => {
  const raw = html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1];
  return raw === undefined ? null : unescape(raw);
};
const formsOn = (html: string) =>
  [...html.matchAll(/data-action="([A-Za-z]+)"/g)].map((match) => match[1]);
const sectionsOn = (html: string) =>
  new Map(
    [...html.matchAll(/<option value="([0-9a-f]{24}):([0-9a-f]{16})">([^<]*)<\/option>/g)].map(
      (match) => [unescape(match[3]!), { policyId: match[1]!, sectionId: match[2]! }],
    ),
  );

let member: TestUser;
let memberBrowser: Browser;
/** Signed in when the file starts and used for nothing else, so its code ages untouched. */
let agedBrowser: Browser;
let startedAt: number;
let codedAt: number;

async function pageOf(path: string, browser = memberBrowser): Promise<string> {
  const page = await browser.get(path);
  expect(page.status, path).toBe(200);
  return page.body;
}

async function freshCode(page: string) {
  if (Date.now() - codedAt < (freshSeconds - 100) * 1000) return;
  await passFreshChallenge(memberBrowser, enrolledFactorOf(member), {
    challenge: freshChallengePath(page),
    returnTo: page,
  });
  codedAt = Date.now();
}

async function change(action: string, page: string, fields: Record<string, string>) {
  await freshCode(page);
  const posted = await post(memberBrowser, action, page, fields);
  expect(posted.status).toBe(200);
  expect(posted.kind, `${action}: ${JSON.stringify(posted.result)}`).toBe("ok");
  return posted.result!;
}

type Policy = { id: string; page: string; title: string };

/** Saves the policy's draft from its editor's sections, changed by `edit`. */
async function redraft(
  policy: Policy,
  edit: (sections: { heading: string; body: string }[]) => object[],
) {
  const html = await pageOf(policy.page);
  await change("savePolicyDraftAction", policy.page, {
    id: policy.id,
    version: fieldOn(html, "version")!,
    title: policy.title,
    sections: JSON.stringify(edit(JSON.parse(fieldOn(html, "sections")!))),
  });
}

async function publish(policy: Policy, changeNote: string) {
  await change("publishPolicyAction", policy.page, {
    id: policy.id,
    version: fieldOn(await pageOf(policy.page), "version")!,
    changeNote,
  });
}

/** A policy published with Booking and Carry-over sections. */
async function publishedPolicy(): Promise<Policy> {
  const created = await change("createPolicyAction", "/admin/policies/new", {
    slug: `stale-policy-${unique()}`,
    title: `Policy ${unique()}`,
  });
  const id = String(created.policyId);
  const policy = { id, page: `/admin/policies/${id}`, title: `Leave ${id.slice(-6)}` };
  await redraft(policy, () => [
    { heading: "Booking", body: "Book two weeks ahead." },
    { heading: "Carry-over", body: "Five days carry over." },
  ]);
  await publish(policy, "First issue");
  return policy;
}

/** A new FAQ linked to the policy's section `heading`; returns its id and page. */
async function faqLinking(policy: Policy, heading: string) {
  const link = sectionsOn(await pageOf("/admin/faq/new")).get(`${policy.title}: ${heading}`);
  expect(link).toBeDefined();
  const created = await change("createFaqAction", "/admin/faq/new", {
    question: `When do I book leave (${unique()})?`,
    answer: "Two weeks ahead.",
    audiences: JSON.stringify(["all"]),
    phrasings: JSON.stringify([]),
    linkedSections: JSON.stringify([link]),
  });
  const id = String(created.faqId);
  return { id, page: `/admin/faq/${id}`, history: `/admin/faq/${id}/history` };
}

/** A policy whose Booking section changed and was published, and the FAQ it marked. */
async function flaggedFaq() {
  const policy = await publishedPolicy();
  const faq = await faqLinking(policy, "Booking");
  await redraft(policy, (sections) =>
    sections.map((section) =>
      section.heading === "Booking" ? { ...section, body: "Book one week ahead." } : section,
    ),
  );
  await publish(policy, "Booking notice shortened");
  return { policy, faq };
}

beforeAll(async () => {
  startedAt = Date.now();
  member = await seedHrAccount("stale", false);
  memberBrowser = await signedInBrowser(member);
  codedAt = Date.now();
  agedBrowser = await signedInBrowser(member);
}, 180_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

describe("an HR member", { timeout: 180_000 }, () => {
  it("sees the FAQs a publish would mark, publishes, and finds exactly those to review", async () => {
    const policy = await publishedPolicy();
    const onBooking = await faqLinking(policy, "Booking");
    const onCarryOver = await faqLinking(policy, "Carry-over");

    await redraft(policy, (sections) =>
      sections.map((section) =>
        section.heading === "Booking" ? { ...section, body: "Book one week ahead." } : section,
      ),
    );
    const before = visibleText(await pageOf(policy.page));
    expect(before).toContain("Publishing marks this FAQ for review");
    expect(before).toContain(`href="/admin/faq/${onBooking.id}"`);
    expect(before).not.toContain(`href="/admin/faq/${onCarryOver.id}"`);
    expect(before).toContain("(Booking)");
    expect(before.indexOf(`href="/admin/faq/${onBooking.id}"`)).toBeLessThan(
      before.indexOf('data-action="publishPolicy"'),
    );

    await publish(policy, "Booking notice shortened");

    const flagged = visibleText(await pageOf(onBooking.page));
    expect(flagged).toContain("Needs review</h2>");
    expect(flagged).toContain(`<li>${policy.title}: Booking</li>`);
    expect(formsOn(flagged)).toEqual(["confirmFaq", "editFaq"]);
    expect(formsOn(await pageOf(onCarryOver.page))).toEqual(["editFaq"]);
    const queue = visibleText(await pageOf("/admin/faq?status=needs_review"));
    expect(queue).toContain(`href="/admin/faq/${onBooking.id}"`);
    expect(queue).not.toContain(`href="/admin/faq/${onCarryOver.id}"`);
    expect(queue).toMatch(/Needs review \(\d+\)/);
  });

  it("confirms a marked FAQ: it is active again, with the review in its history", async () => {
    const { faq } = await flaggedFaq();
    await change("confirmFaqAction", faq.page, {
      id: faq.id,
      version: fieldOn(await pageOf(faq.page), "version")!,
    });
    const html = visibleText(await pageOf(faq.page));
    expect(html).not.toContain("Needs review</h2>");
    expect(formsOn(html)).toEqual(["editFaq"]);
    const history = visibleText(await pageOf(faq.history));
    expect(history).toContain("Version 2 (current)");
    expect(history).toContain("Reason: Reviewed against version 2 of the policy");
    expect(visibleText(await pageOf("/admin/faq?status=needs_review"))).not.toContain(
      `href="/admin/faq/${faq.id}"`,
    );
  });

  it("reads a past version of a policy as it was published, from the history", async () => {
    const { policy } = await flaggedFaq();
    const history = visibleText(await pageOf(`${policy.page}/history`));
    expect(history).toContain(`href="${policy.page}/history/1"`);
    const first = visibleText(await pageOf(`${policy.page}/history/1`));
    expect(first).toContain("Book two weeks ahead.");
    expect(first).toContain("First issue");
    expect(formsOn(first)).toEqual([]);
    expect(visibleText(await pageOf(`${policy.page}/history/2`))).toContain("Book one week ahead.");
    expect((await memberBrowser.get(`${policy.page}/history/3`)).status).toBe(404);
  });
});

describe("callers who may not confirm a review", () => {
  let target: Awaited<ReturnType<typeof flaggedFaq>>;
  beforeAll(async () => {
    target = await flaggedFaq();
  }, 180_000);
  const confirm = () => ({ id: target.faq.id, version: "2" });

  it.each([
    ["an employee", async () => signedInBrowser(await createTestUser("employee", "stale"))],
    ["a manager", async () => signedInBrowser(await createTestUser("manager", "stale"))],
    [
      "a disabled HR member",
      async () => {
        const disabled = await seedHrAccount("stale-disabled", false);
        const browser = await signedInBrowser(disabled);
        await disableMembershipOnly(disabled);
        return browser;
      },
    ],
  ])("%s is forbidden, and sent away from a past version", async (_case, open) => {
    const browser = await open();
    const posted = await post(browser, "confirmFaqAction", target.faq.page, confirm());
    expect(posted.status).toBe(200);
    expect(posted.kind, JSON.stringify(posted.result)).toBe("forbidden");
    const page = await browser.get(`${target.policy.page}/history/1`);
    expect(page.status).toBe(307);
    expect(page.location).toBe("/access-denied");
    expect(fieldOn(await pageOf(target.faq.page), "version")).toBe("2");
  });

  it.each([
    ["no Origin", { origin: null }],
    ["a cross-site fetch", { site: "cross-site" }],
  ])("a post with %s is refused by the action's own check", async (_case, options) => {
    const posted = await post(
      memberBrowser,
      "confirmFaqAction",
      target.faq.page,
      confirm(),
      options,
    );
    expect(posted.status).toBe(200);
    expect(posted.kind).toBe("forbidden");
    expect(fieldOn(await pageOf(target.faq.page), "version")).toBe("2");
  });

  it("a post with a foreign Origin is refused by Next.js before the action runs", async () => {
    const serverLogPath = inject("serverLogPath");
    const refusals = () =>
      readFileSync(serverLogPath, "utf8").split("Invalid Server Actions request").length - 1;
    const before = refusals();
    const posted = await post(memberBrowser, "confirmFaqAction", target.faq.page, confirm(), {
      origin: "https://elsewhere.example.com",
    });
    expect(posted.kind).toBeNull();
    expect(posted.status).toBe(500);
    await expect.poll(refusals).toBe(before + 1);
    expect(fieldOn(await pageOf(target.faq.page), "version")).toBe("2");
  });

  it("a confirm from a page opened before a later change is told of a conflict", async () => {
    await freshCode(target.faq.page);
    const posted = await post(memberBrowser, "confirmFaqAction", target.faq.page, {
      id: target.faq.id,
      version: "1",
    });
    expect(posted.status).toBe(200);
    expect(posted.kind, JSON.stringify(posted.result)).toBe("conflict");
    expect(fieldOn(await pageOf(target.faq.page), "version")).toBe("2");
  });
});

describe("a code older than a review allows", () => {
  it(
    "is asked for again, returning to the FAQ, and the same confirm then goes through",
    { timeout: (freshSeconds + 240) * 1000 },
    async () => {
      const { faq } = await flaggedFaq();
      const waitMs = startedAt + (freshSeconds + 5) * 1000 - Date.now();
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

      const fields = {
        id: faq.id,
        version: fieldOn(await pageOf(faq.page, agedBrowser), "version")!,
      };
      const refused = await post(agedBrowser, "confirmFaqAction", faq.page, fields);
      expect(refused.status).toBe(200);
      expect(refused.kind, JSON.stringify(refused.result)).toBe("reauthenticate");
      expect(refused.result!.to).toBe(freshChallengePath(faq.page));
      expect(visibleText(await pageOf(faq.page, agedBrowser))).toContain("Needs review</h2>");

      await passFreshChallenge(agedBrowser, enrolledFactorOf(member), {
        challenge: freshChallengePath(faq.page),
        returnTo: faq.page,
      });
      const confirmed = await post(agedBrowser, "confirmFaqAction", faq.page, fields);
      expect(confirmed.kind, JSON.stringify(confirmed.result)).toBe("ok");
      expect(visibleText(await pageOf(faq.page, agedBrowser))).not.toContain("Needs review</h2>");
    },
  );
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
