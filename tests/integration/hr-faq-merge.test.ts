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
 * Merging and splitting FAQs over HTTP: an HR member merges one FAQ into another and splits
 * phrasings off into a new FAQ, each behind a recent code since members read the change at once;
 * merges stay one step deep; and every other caller is refused before anything is written. Each
 * action is posted as the browser's form would post it, to the built application.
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
  await freshCode("/admin/faq/new");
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
  member = await seedHrAccount("faq-merge", false);
  memberBrowser = await signedInBrowser(member);
  codedAt = Date.now();
  agedBrowser = await signedInBrowser(member);
}, 180_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

const mergePage = (id: string) => `/admin/faq/${id}/merge`;
const splitPage = (id: string) => `/admin/faq/${id}/split`;
const listOn = (html: string, name: string) => JSON.parse(fieldOn(html, name) ?? "[]") as string[];

/** The merge form's fields for merging `from` into `into`, as the compare page gives them. */
async function mergeFields(from: string, into: string, browser = memberBrowser) {
  const html = await pageOf(`${mergePage(from)}?into=${into}`, browser);
  expect(formsOn(html)).toEqual(["mergeFaq"]);
  return {
    id: from,
    version: fieldOn(html, "version")!,
    into,
    intoVersion: fieldOn(html, "intoVersion")!,
    reason: "Same question",
  };
}

describe("an HR member", { timeout: 180_000 }, () => {
  it("merges an FAQ into another, which gains its question and phrasings", async () => {
    const into = await newFaq({ phrasings: ["Time off allowance"] });
    const from = await newFaq({ question: `Holiday days (${unique()})?`, phrasings: ["Days off"] });
    const fromQuestion = unescape(
      (await pageOf(from.page)).match(/name="question"[^>]* value="([^"]*)"/)![1]!,
    );
    expect(await pageOf(mergePage(from.id))).toContain(`<option value="${into.id}">`);

    await freshCode(mergePage(from.id));
    const merged = await change(
      "mergeFaqAction",
      mergePage(from.id),
      await mergeFields(from.id, into.id),
    );
    expect(merged.faqId).toBe(into.id);

    const kept = await pageOf(into.page);
    expect(listOn(kept, "phrasings")).toEqual(["Time off allowance", fromQuestion, "Days off"]);
    expect(visibleText(await pageOf(into.history))).toContain(
      `Merged in FAQ ${from.id}: Same question`,
    );
    const gone = await pageOf(from.page);
    expect(formsOn(gone)).toEqual([]);
    expect(gone).toContain(`href="/admin/faq/${into.id}"`);
  });

  it("keeps merges one step deep: an FAQ merged into a merged one is re-pointed", async () => {
    const [a, b, c] = [await newFaq(), await newFaq(), await newFaq()];
    await change("mergeFaqAction", mergePage(a.id), await mergeFields(a.id, b.id));
    await change("mergeFaqAction", mergePage(b.id), await mergeFields(b.id, c.id));
    for (const merged of [a, b]) {
      expect(await pageOf(merged.page)).toContain(`href="/admin/faq/${c.id}"`);
    }
    // A merged FAQ is neither offered as the one to keep nor merged again.
    const choices = await pageOf(mergePage(c.id));
    for (const merged of [a, b]) expect(choices).not.toContain(`value="${merged.id}"`);
    expect(formsOn(await pageOf(`${mergePage(a.id)}?into=${c.id}`))).toEqual([]);
    const refused = await post(memberBrowser, "mergeFaqAction", mergePage(c.id), {
      id: c.id,
      version: fieldOn(await pageOf(c.page), "version")!,
      into: a.id,
      intoVersion: "3",
      reason: "No",
    });
    expect(refused.status).toBe(200);
    expect(refused.kind, JSON.stringify(refused.result)).toBe("invalid");
  });

  it("is told of a conflict when either FAQ changed since the page was opened", async () => {
    const [from, into] = [await newFaq(), await newFaq()];
    const fields = await mergeFields(from.id, into.id);
    await change("editFaqAction", into.page, editFields(await pageOf(into.page), into.id, {}));
    const stale = await post(memberBrowser, "mergeFaqAction", mergePage(from.id), fields);
    expect(stale.status).toBe(200);
    expect(stale.kind, JSON.stringify(stale.result)).toBe("conflict");
    expect(formsOn(await pageOf(from.page))).toEqual(["editFaq"]);
  });

  it("splits chosen phrasings off into a new FAQ", async () => {
    const source = await newFaq({ phrasings: ["Carry over days", "Book leave"] });
    const html = await pageOf(splitPage(source.id));
    expect(formsOn(html)).toEqual(["splitFaq"]);
    const split = await change("splitFaqAction", splitPage(source.id), {
      id: source.id,
      version: fieldOn(html, "version")!,
      question: `What happens to unused leave (${unique()})?`,
      answer: "Up to five days carry over.",
      audiences: JSON.stringify(["all"]),
      phrasings: JSON.stringify(["Carry over days"]),
      linkedSections: JSON.stringify([]),
      reason: "A different question",
    });
    const created = `/admin/faq/${String(split.faqId)}`;
    expect(listOn(await pageOf(created), "phrasings")).toEqual(["Carry over days"]);
    expect(listOn(await pageOf(source.page), "phrasings")).toEqual(["Book leave"]);
    expect(visibleText(await pageOf(`${source.history}`))).toContain(
      `Split into FAQ ${String(split.faqId)}: A different question`,
    );
  });
});

describe("callers who may not merge or split", () => {
  let from: Awaited<ReturnType<typeof newFaq>>;
  let into: Awaited<ReturnType<typeof newFaq>>;
  beforeAll(async () => {
    await freshCode("/admin/faq/new");
    from = await newFaq({ phrasings: ["Kept apart"] });
    into = await newFaq();
  }, 180_000);
  const posts = () =>
    [
      [
        "mergeFaqAction",
        mergePage(from.id),
        { id: from.id, version: "1", into: into.id, intoVersion: "1", reason: "No" },
      ],
      [
        "splitFaqAction",
        splitPage(from.id),
        {
          id: from.id,
          version: "1",
          ...content({ phrasings: ["Kept apart"] }),
          reason: "No",
        },
      ],
    ] as const;
  const unchanged = async () => {
    expect(fieldOn(await pageOf(from.page), "version")).toBe("1");
    expect(fieldOn(await pageOf(into.page), "version")).toBe("1");
  };

  it.each([
    ["an employee", async () => signedInBrowser(await createTestUser("employee", "faq-merge"))],
    ["a manager", async () => signedInBrowser(await createTestUser("manager", "faq-merge"))],
    [
      "a disabled HR member",
      async () => {
        const disabled = await seedHrAccount("faq-merge-disabled", false);
        const browser = await signedInBrowser(disabled);
        await disableMembershipOnly(disabled);
        return browser;
      },
    ],
  ])("%s is sent away from the pages and forbidden every post", async (_case, open) => {
    const browser = await open();
    for (const path of [mergePage(from.id), splitPage(from.id)]) {
      const page = await browser.get(path);
      expect(page.status, path).toBe(307);
      expect(page.location, path).toBe("/access-denied");
    }
    for (const [action, page, fields] of posts()) {
      const posted = await post(browser, action, page, fields);
      expect(posted.status, action).toBe(200);
      expect(posted.kind, `${action}: ${JSON.stringify(posted.result)}`).toBe("forbidden");
    }
    await unchanged();
  });

  it.each([
    ["no Origin", { origin: null }],
    ["a cross-site fetch", { site: "cross-site" }],
  ])("a post with %s is refused by the action's own check", async (_case, options) => {
    for (const [action, page, fields] of posts()) {
      const posted = await post(memberBrowser, action, page, fields, options);
      expect(posted.status, action).toBe(200);
      expect(posted.kind, action).toBe("forbidden");
    }
    await unchanged();
  });

  it("a post with a foreign Origin is refused by Next.js before the action runs", async () => {
    const refusals = () =>
      readFileSync(serverLogPath, "utf8").split("Invalid Server Actions request").length - 1;
    const before = refusals();
    const [action, page, fields] = posts()[0];
    const posted = await post(memberBrowser, action, page, fields, {
      origin: "https://elsewhere.example.com",
    });
    expect(posted.kind).toBeNull();
    expect(posted.status).toBe(500);
    await expect.poll(refusals).toBe(before + 1);
    await unchanged();
  });
});

describe("a code older than a merge or split allows", () => {
  it(
    "is asked for again, returning to the merge page, and the same merge then goes through",
    { timeout: (freshSeconds + 240) * 1000 },
    async () => {
      await freshCode("/admin/faq/new");
      const [from, into] = [await newFaq({ phrasings: ["Aged apart"] }), await newFaq()];
      const waitMs = startedAt + (freshSeconds + 5) * 1000 - Date.now();
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

      const fields = await mergeFields(from.id, into.id, agedBrowser);
      const refused = await post(agedBrowser, "mergeFaqAction", mergePage(from.id), fields);
      expect(refused.status).toBe(200);
      expect(refused.kind, JSON.stringify(refused.result)).toBe("reauthenticate");
      expect(refused.result!.to).toBe(freshChallengePath(mergePage(from.id)));
      const split = await post(agedBrowser, "splitFaqAction", splitPage(from.id), {
        id: from.id,
        version: fields.version,
        ...content({ phrasings: ["Aged apart"] }),
        reason: "Apart",
      });
      expect(split.kind, JSON.stringify(split.result)).toBe("reauthenticate");
      expect(split.result!.to).toBe(freshChallengePath(splitPage(from.id)));
      expect(formsOn(await pageOf(from.page, agedBrowser))).toEqual(["editFaq"]);

      await passFreshChallenge(agedBrowser, enrolledFactorOf(member), {
        challenge: freshChallengePath(mergePage(from.id)),
        returnTo: mergePage(from.id),
      });
      const merged = await post(agedBrowser, "mergeFaqAction", mergePage(from.id), fields);
      expect(merged.kind, JSON.stringify(merged.result)).toBe("ok");
      expect(formsOn(await pageOf(from.page, agedBrowser))).toEqual([]);
    },
  );
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
