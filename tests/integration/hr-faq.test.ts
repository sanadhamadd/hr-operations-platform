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
  signIn,
  type TestUser,
} from "./support";

/*
 * The HR FAQ pages over HTTP: an HR member creates an FAQ linked to a published policy section,
 * edits it and restores an earlier version, each behind a recent code since members read the
 * change at once; and every other caller is refused before anything is written. Each action is
 * posted as the browser's form would post it, to the built application.
 */

const serverLogPath = inject("serverLogPath");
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
const formsOn = (html: string) =>
  [...html.matchAll(/data-action="([A-Za-z]+)"/g)].map((match) => match[1]);
/** The sections the editor offers to link, by label. */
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
/** When the member last entered a code: signing in counts. */
let codedAt: number;

/** A page as the HR member sees it. */
async function pageOf(path: string, browser = memberBrowser): Promise<string> {
  const page = await browser.get(path);
  expect(page.status, path).toBe(200);
  return page.body;
}

/** A new code when the last one is near the five-minute window, so no change is refused. */
async function freshCode(page: string) {
  if (Date.now() - codedAt < (freshSeconds - 100) * 1000) return;
  await passFreshChallenge(memberBrowser, enrolledFactorOf(member), {
    challenge: freshChallengePath(page),
    returnTo: page,
  });
  codedAt = Date.now();
}

/** Posts a change from its page after a new code, if one is due, and expects it saved. */
async function change(action: string, page: string, fields: Record<string, string>) {
  await freshCode(page);
  const posted = await post(memberBrowser, action, page, fields);
  expect(posted.status).toBe(200);
  expect(posted.kind, `${action}: ${JSON.stringify(posted.result)}`).toBe("ok");
  return posted.result!;
}

/** A published policy with the two sections given; returns its id and editor page. */
async function publishedPolicy(headings: readonly string[]) {
  const created = await change("createPolicyAction", "/admin/policies/new", {
    slug: `faq-policy-${unique()}`,
    title: `Policy ${unique()}`,
  });
  const id = String(created.policyId);
  const page = `/admin/policies/${id}`;
  await change("savePolicyDraftAction", page, {
    id,
    version: fieldOn(await pageOf(page), "version")!,
    title: `Policy ${id.slice(-6)}`,
    sections: JSON.stringify(headings.map((heading) => ({ heading, body: `${heading} text.` }))),
  });
  await change("publishPolicyAction", page, {
    id,
    version: fieldOn(await pageOf(page), "version")!,
    changeNote: "First issue",
  });
  return { id, page, title: `Policy ${id.slice(-6)}` };
}

const content = (change: Record<string, unknown> = {}) => {
  const value = {
    question: `How do I book leave (${unique()})?`,
    answer: "Ask your manager.",
    audiences: ["all"],
    phrasings: ["Where do I request time off?"],
    linkedSections: [] as unknown[],
    ...change,
  };
  return {
    question: value.question,
    answer: value.answer,
    audiences: JSON.stringify(value.audiences),
    phrasings: JSON.stringify(value.phrasings),
    linkedSections: JSON.stringify(value.linkedSections),
  };
};

/** A new FAQ for everyone; returns its id and page. */
async function newFaq(change: Record<string, unknown> = {}) {
  const created = await post(memberBrowser, "createFaqAction", "/admin/faq/new", content(change));
  expect(created.kind, JSON.stringify(created.result)).toBe("ok");
  const id = String(created.result!.faqId);
  return { id, page: `/admin/faq/${id}`, history: `/admin/faq/${id}/history` };
}

/** The editor's fields, as it would post them unchanged, with the changes given. */
const editFields = (html: string, id: string, change: Record<string, string>) => ({
  id,
  version: fieldOn(html, "version")!,
  question: unescape(html.match(/name="question"[^>]* value="([^"]*)"/)![1]!),
  answer: unescape(html.match(/name="answer"[^>]*>([^<]*)<\/textarea>/)![1]!),
  audiences: fieldOn(html, "audiences")!,
  phrasings: fieldOn(html, "phrasings")!,
  linkedSections: fieldOn(html, "linkedSections")!,
  reason: "Clearer",
  ...change,
});

beforeAll(async () => {
  startedAt = Date.now();
  member = await seedHrAccount("faq", false);
  memberBrowser = await signedInBrowser(member);
  codedAt = Date.now();
  agedBrowser = await signedInBrowser(member);
}, 180_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

// A new code can wait for the next 30-second step, so these allow more than the default time.
describe("an HR member", { timeout: 180_000 }, () => {
  it("creates, edits and restores an FAQ: version 1 comes back as version 3", async () => {
    const policy = await publishedPolicy(["Booking", "Carry-over"]);
    const newPage = await pageOf("/admin/faq/new");
    expect(formsOn(newPage)).toEqual(["createFaq"]);
    const booking = sectionsOn(newPage).get(`${policy.title}: Booking`);
    expect(booking).toBeDefined();

    await freshCode("/admin/faq/new");
    const { id, page, history } = await newFaq({
      answer: "Ask your manager two weeks ahead.",
      linkedSections: [booking],
    });
    let html = await pageOf(page);
    expect(formsOn(html)).toEqual(["editFaq"]);
    expect(visibleText(html)).toContain(`${policy.title}: Booking`);

    await change("editFaqAction", page, editFields(html, id, { answer: "Ask HR one week ahead." }));
    html = await pageOf(history);
    expect(visibleText(html)).toContain("Version 2 (current)");
    expect(html.match(new RegExp(`<code>${member.userId}</code>`, "g"))).toHaveLength(2);
    expect(visibleText(html)).toContain("Reason: Clearer");
    expect(formsOn(html)).toEqual(["restoreFaq"]);

    await change("restoreFaqAction", history, {
      id,
      version: fieldOn(html, "version")!,
      number: "1",
      reason: "Back to the first answer",
    });
    html = await pageOf(history);
    expect(visibleText(html)).toContain("Version 3 (current)");
    expect(visibleText(html)).toContain("Reason: Back to the first answer");
    expect(formsOn(html)).toEqual(["restoreFaq", "restoreFaq"]);
    expect(await pageOf(page)).toContain("Ask your manager two weeks ahead.</textarea>");

    const listed = visibleText(await pageOf("/admin/faq?status=active&audience=all"));
    expect(listed).toContain(`href="/admin/faq/${id}"`);
    expect(visibleText(await pageOf("/admin/faq?status=merged"))).not.toContain(
      `href="/admin/faq/${id}"`,
    );
  });

  it("sees a linked section the policy no longer publishes, rather than losing it", async () => {
    const policy = await publishedPolicy(["Booking", "Carry-over"]);
    const carryOver = sectionsOn(await pageOf("/admin/faq/new")).get(`${policy.title}: Carry-over`);
    await freshCode("/admin/faq/new");
    const { page } = await newFaq({ linkedSections: [carryOver] });

    // The next published version of the policy drops the section.
    const draft = await pageOf(policy.page);
    const kept = (JSON.parse(fieldOn(draft, "sections")!) as { heading: string }[]).filter(
      (section) => section.heading === "Booking",
    );
    await change("savePolicyDraftAction", policy.page, {
      id: policy.id,
      version: fieldOn(draft, "version")!,
      title: policy.title,
      sections: JSON.stringify(kept),
    });
    await change("publishPolicyAction", policy.page, {
      id: policy.id,
      version: fieldOn(await pageOf(policy.page), "version")!,
      changeNote: "Carry-over removed",
    });

    const html = await pageOf(page);
    expect(visibleText(html)).toContain("No longer in the published policy");
    expect(JSON.parse(fieldOn(html, "linkedSections")!)).toEqual([carryOver]);
  });

  it("is told of a conflict when the FAQ changed since the page was opened", async () => {
    await freshCode("/admin/faq/new");
    const { id, page } = await newFaq();
    const fields = editFields(await pageOf(page), id, { answer: "First change." });
    await change("editFaqAction", page, fields);
    const stale = await post(memberBrowser, "editFaqAction", page, {
      ...fields,
      answer: "Second change.",
    });
    expect(stale.status).toBe(200);
    expect(stale.kind, JSON.stringify(stale.result)).toBe("conflict");
    expect(await pageOf(page)).toContain("First change.</textarea>");
  });

  it("is refused lists that cannot be read, naming only the field", async () => {
    await freshCode("/admin/faq/new");
    const posted = await post(memberBrowser, "createFaqAction", "/admin/faq/new", {
      ...content(),
      audiences: "[",
    });
    expect(posted.status).toBe(200);
    expect(posted.result).toMatchObject({ kind: "invalid", field: "audiences" });
  });
});

describe("callers who may not change FAQs", () => {
  let target: { id: string; page: string; history: string };
  beforeAll(async () => {
    await freshCode("/admin/faq/new");
    target = await newFaq();
  }, 120_000);

  const everyAction = () =>
    [
      ["createFaqAction", "/admin/faq/new", content()],
      ["editFaqAction", target.page, { id: target.id, version: "1", ...content(), reason: "No" }],
      [
        "restoreFaqAction",
        target.history,
        { id: target.id, version: "1", number: "1", reason: "No" },
      ],
    ] as const;
  const pages = () => ["/admin/faq", "/admin/faq/new", target.page, target.history];

  it.each([
    ["an employee", async () => signedInBrowser(await createTestUser("employee", "faq"))],
    ["a manager", async () => signedInBrowser(await createTestUser("manager", "faq"))],
    [
      "a disabled HR member",
      async () => {
        const disabled = await seedHrAccount("faq-disabled", false);
        const browser = await signedInBrowser(disabled);
        await disableMembershipOnly(disabled);
        return browser;
      },
    ],
  ])("%s is sent away from every page, and every post is forbidden", async (_case, open) => {
    const browser = await open();
    for (const path of pages()) {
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
    expect(fieldOn(await pageOf(target.page), "version")).toBe("1");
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
    expect(fieldOn(await pageOf(target.page), "version")).toBe("1");
  });

  it("a post with a foreign Origin is refused by Next.js before the action runs", async () => {
    const refusals = () =>
      readFileSync(serverLogPath, "utf8").split("Invalid Server Actions request").length - 1;
    const before = refusals();
    const posted = await post(
      memberBrowser,
      "restoreFaqAction",
      target.history,
      { id: target.id, version: "1", number: "1", reason: "No" },
      { origin: "https://elsewhere.example.com" },
    );
    expect(posted.kind).toBeNull();
    expect(posted.status).toBe(500);
    await expect.poll(refusals).toBe(before + 1);
    expect(fieldOn(await pageOf(target.page), "version")).toBe("1");
  });
});

describe("a session without its second factor", () => {
  it("is sent to the challenge from the FAQ pages, and every post is refused", async () => {
    const aal1 = new Browser();
    expect((await signIn(aal1, await createTestUser("hr", "faq-aal1"))).location).toBe(
      "/auth/two-factor",
    );
    await freshCode("/admin/faq/new");
    const target = await newFaq();
    for (const path of ["/admin/faq", "/admin/faq/new", target.page]) {
      const opened = await aal1.get(path);
      expect(opened.status, path).toBe(307);
      expect(opened.location, path).toBe(
        `/auth/two-factor?${new URLSearchParams({ returnTo: path })}`,
      );
    }
    for (const [action, page, fields] of [
      ["createFaqAction", "/admin/faq/new", content()],
      ["editFaqAction", target.page, { id: target.id, version: "1", ...content(), reason: "No" }],
      [
        "restoreFaqAction",
        target.history,
        { id: target.id, version: "1", number: "1", reason: "No" },
      ],
    ] as const) {
      const refused = await post(aal1, action, page, { ...fields });
      expect(refused.status, action).toBe(200);
      expect(refused.kind, `${action}: ${JSON.stringify(refused.result)}`).toBe("second-factor");
    }
    expect(fieldOn(await pageOf(target.page), "version")).toBe("1");
  });
});

describe("a code older than an FAQ change allows", () => {
  it(
    "is asked for again, returning to the history page, and the same restore then goes through",
    { timeout: (freshSeconds + 240) * 1000 },
    async () => {
      await freshCode("/admin/faq/new");
      const { id, page, history } = await newFaq({ answer: "The first answer." });
      await change(
        "editFaqAction",
        page,
        editFields(await pageOf(page), id, { answer: "The second answer." }),
      );
      const waitMs = startedAt + (freshSeconds + 5) * 1000 - Date.now();
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

      const html = await pageOf(history, agedBrowser);
      const fields = { id, version: fieldOn(html, "version")!, number: "1", reason: "Undo" };
      const refused = await post(agedBrowser, "restoreFaqAction", history, fields);
      expect(refused.status).toBe(200);
      expect(refused.kind, JSON.stringify(refused.result)).toBe("reauthenticate");
      expect(refused.result!.to).toBe(freshChallengePath(history));
      const edit = await post(
        agedBrowser,
        "editFaqAction",
        page,
        editFields(await pageOf(page, agedBrowser), id, { answer: "Unsaved." }),
      );
      expect(edit.kind, JSON.stringify(edit.result)).toBe("reauthenticate");
      expect(edit.result!.to).toBe(freshChallengePath(page));
      const unsaved = content({ question: `Never created (${unique()})?` });
      const create = await post(agedBrowser, "createFaqAction", "/admin/faq/new", unsaved);
      expect(create.kind, JSON.stringify(create.result)).toBe("reauthenticate");
      expect(create.result!.to).toBe(freshChallengePath("/admin/faq/new"));
      expect(visibleText(await pageOf("/admin/faq", agedBrowser))).not.toContain(unsaved.question);
      expect(await pageOf(page, agedBrowser)).toContain("The second answer.</textarea>");

      await passFreshChallenge(agedBrowser, enrolledFactorOf(member), {
        challenge: freshChallengePath(history),
        returnTo: history,
      });
      const restored = await post(agedBrowser, "restoreFaqAction", history, fields);
      expect(restored.kind, JSON.stringify(restored.result)).toBe("ok");
      expect(await pageOf(page, agedBrowser)).toContain("The first answer.</textarea>");
    },
  );
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
