import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

import { freshChallengePath } from "@/lib/auth/two-factor";

import { passFreshChallenge } from "./factor-trust";
import {
  appUrl,
  type Browser,
  createTestUser,
  deleteTestUsers,
  enrolledFactorOf,
  expectNoCredentialLeaks,
  seedHrAccount,
  signedInBrowser,
  type TestUser,
} from "./support";

/*
 * The ask box over HTTP, against the production build. Without the local model, which CI never
 * has, every member's ask is unavailable and only the gates are checked. Where the model was
 * fetched by hand, HR writes FAQs through its own actions, the indexer embeds them with the
 * model, and members ask: answered, possible then yes or no, not answered, and the day's limit,
 * which the suite's server sets to five.
 */

const modelDirectory = inject("askModelDirectory");
const serverLogPath = inject("serverLogPath");
const unique = () => randomUUID().slice(0, 8);
const askPage = "/chat";

/** The built application's id for each action used here, by its exported name. */
const actionIds = (() => {
  const manifest = JSON.parse(
    readFileSync(join(process.cwd(), ".next/server/server-reference-manifest.json"), "utf8"),
  ) as { node: Record<string, { filename?: string; exportedName?: string }> };
  const files = [
    "src/app/(employee)/chat/actions.ts",
    "src/app/admin/faq/actions.ts",
    "src/app/admin/policies/actions.ts",
  ];
  const ids = new Map<string, string>();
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

/** The first JSON object in `body` that starts with a "kind", read whole, nested parts included. */
function resultIn(body: string): Record<string, unknown> | null {
  const start = body.indexOf('{"kind":"');
  if (start < 0) return null;
  let depth = 0;
  let quoted = false;
  for (let index = start; index < body.length; index++) {
    const char = body[index];
    if (quoted) {
      if (char === "\\") index++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) {
      return JSON.parse(body.slice(start, index + 1)) as Record<string, unknown>;
    }
  }
  return null;
}

type Posted = { status: number; body: string; result: Record<string, unknown> | null };

/** Posts an action as useActionState does, from this site unless `origin` says otherwise. */
async function post(
  browser: Browser,
  action: string,
  page: string,
  fields: Record<string, string>,
  {
    origin = new URL(appUrl).origin,
    site = "same-origin",
  }: { origin?: string; site?: string } = {},
): Promise<Posted> {
  const id = actionIds.get(action);
  if (!id) throw new Error(`The build has no ${action}.`);
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  const body = await encodeReply([null, form]);
  const response = await browser.request(page, {
    method: "POST",
    headers: { "next-action": id, accept: "text/x-component", origin, "sec-fetch-site": site },
    body,
  });
  return { status: response.status, body: response.body, result: resultIn(response.body) };
}

const ask = (browser: Browser, question: string) =>
  post(browser, "askAction", askPage, { question });

/** What the browser must never be sent about a match. */
function expectNoInternals(body: string) {
  expect(body).not.toMatch(
    /needs_review|"score"|"band"|loweredBy|candidateIds|groupId|"status"|"versionId"|"citations"/,
  );
}

let employeeBrowser: Browser;

beforeAll(async () => {
  employeeBrowser = await signedInBrowser(await createTestUser("employee", "ask-gates"));
}, 120_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

describe("the ask box's gates", { timeout: 60_000 }, () => {
  it("shows a signed-in member the box", async () => {
    const page = await employeeBrowser.get(askPage);
    expect(page.status).toBe(200);
    expect(page.body).toMatch(/<textarea[^>]*name="question"/);
  });

  it("refuses a post from another site", async () => {
    const fields = { question: "How much annual leave do I get?" };
    // The framework refuses an Origin from another host before the action runs at all.
    const foreign = await post(employeeBrowser, "askAction", askPage, fields, {
      origin: "https://evil.example",
      site: "cross-site",
    });
    expect(foreign.status).toBeGreaterThanOrEqual(400);
    expect(foreign.result).toBeNull();
    // A cross-site fetch that names this host reaches the action, whose own check refuses it.
    const crossSite = await post(employeeBrowser, "askAction", askPage, fields, {
      site: "cross-site",
    });
    expect(crossSite.result).toEqual({ kind: "forbidden" });
  });

  it("refuses words too short or too long before anything else", async () => {
    expect((await ask(employeeBrowser, "hi")).result).toEqual({
      kind: "invalid",
      reason: "too_short",
    });
    expect((await ask(employeeBrowser, "a".repeat(301))).result).toEqual({
      kind: "invalid",
      reason: "too_long",
    });
  });

  it.skipIf(modelDirectory !== "")("is unavailable without the model", async () => {
    expect((await ask(employeeBrowser, "How much annual leave do I get?")).result).toEqual({
      kind: "unavailable",
    });
  });
});

describe.skipIf(modelDirectory === "")("asking with the model", { timeout: 300_000 }, () => {
  const freshSeconds = 300;
  let hr: TestUser;
  let hrBrowser: Browser;
  let codedAt = 0;
  const topic = unique();
  const answeredPhrase = `How do I book a bicycle locker at the ${topic} office`;
  const possiblePhrase = `How do I claim the home broadband allowance for team ${topic}`;
  let answered: { id: string };
  let near: { id: string }[];
  let forManagers: { id: string };
  // An FAQ only managers read, on a topic no other FAQ here touches.
  const managersOnlyPhrase = `What is the executive heron parking allowance in region ${topic}`;
  let managersOnly: { id: string };
  let policy: { slug: string; sectionId: string };

  async function change(action: string, page: string, fields: Record<string, string>) {
    if (Date.now() - codedAt > (freshSeconds - 100) * 1000) {
      await passFreshChallenge(hrBrowser, enrolledFactorOf(hr), {
        challenge: freshChallengePath(page),
        returnTo: page,
      });
      codedAt = Date.now();
    }
    const posted = await post(hrBrowser, action, page, fields);
    expect(posted.result?.kind, `${action}: ${JSON.stringify(posted.result)}`).toBe("ok");
    return posted.result!;
  }

  const fieldOn = async (path: string, name: string) =>
    (await hrBrowser.get(path)).body.match(new RegExp(`name="${name}" value="([^"]*)"`))![1]!;

  async function faq(phrasing: string, extra: Record<string, unknown> = {}) {
    const created = await change("createFaqAction", "/admin/faq/new", {
      question: `${phrasing}?`,
      answer: `The answer to: ${phrasing}.`,
      audiences: JSON.stringify(["all"]),
      phrasings: JSON.stringify([phrasing]),
      linkedSections: JSON.stringify([]),
      ...Object.fromEntries(
        Object.entries(extra).map(([key, value]) => [key, JSON.stringify(value)]),
      ),
    });
    return { id: String(created.faqId) };
  }

  beforeAll(async () => {
    hr = await seedHrAccount("ask-writer", false);
    hrBrowser = await signedInBrowser(hr);
    codedAt = Date.now();

    const slug = `ask-${topic}`;
    const created = await change("createPolicyAction", "/admin/policies/new", {
      slug,
      title: `Lockers ${topic}`,
    });
    const page = `/admin/policies/${String(created.policyId)}`;
    await change("savePolicyDraftAction", page, {
      id: String(created.policyId),
      version: await fieldOn(page, "version"),
      title: `Lockers ${topic}`,
      sections: JSON.stringify([{ heading: "Bicycles", body: "Lockers are free." }]),
    });
    await change("publishPolicyAction", page, {
      id: String(created.policyId),
      version: await fieldOn(page, "version"),
      changeNote: "First issue",
    });
    const published = (await employeeBrowser.get(`/policies/${slug}`)).body;
    policy = { slug, sectionId: published.match(/<h2 id="s-([0-9a-f]{16})"/)![1]! };

    answered = await faq(answeredPhrase, {
      linkedSections: [{ policyId: String(created.policyId), sectionId: policy.sectionId }],
    });
    near = [await faq(possiblePhrase), await faq(`${possiblePhrase} each month`)];
    forManagers = await faq(`${possiblePhrase} as a manager`, { audiences: ["managers"] });
    managersOnly = await faq(managersOnlyPhrase, { audiences: ["managers"] });

    execFileSync("npm", ["run", "--silent", "index:reconcile"], {
      env: {
        ...process.env,
        MONGODB_DATABASE: inject("mongoDatabase"),
        MONGODB_INDEXER_URL: inject("indexerUrl"),
        EMBEDDING_MODEL_DIR: modelDirectory,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  }, 300_000);

  it("answers a clear question with the FAQ and its cited passage, and nothing internal", async () => {
    const browser = await signedInBrowser(await createTestUser("employee", "ask-answered"));
    // The vector index catches up with the indexer on its own time.
    let posted!: Posted;
    await vi.waitFor(
      async () => {
        posted = await ask(browser, answeredPhrase);
        expect(posted.result?.kind).toBe("answered");
      },
      { timeout: 60_000, interval: 2_000 },
    );
    expect(Object.keys(posted.result!).sort()).toEqual(["faq", "kind", "questionId"]);
    const shown = posted.result!.faq as Record<string, unknown>;
    expect(Object.keys(shown).sort()).toEqual([
      "answer",
      "form",
      "id",
      "passages",
      "question",
      "underReview",
    ]);
    expect(shown.underReview).toBe(false);
    // The FAQ links no form, so the answer offers none.
    expect(shown.form).toBeNull();
    expect(shown.id).toBe(answered.id);
    expect(shown.passages).toEqual([
      {
        title: `Lockers ${topic}`,
        heading: "Bicycles",
        body: "Lockers are free.",
        href: `/policies/${policy.slug}#s-${policy.sectionId}`,
      },
    ]);
    expectNoInternals(posted.body);

    // Nothing here answers it: it goes to HR, with only sections of published policies, if any.
    const unanswered = (await ask(browser, `Zebra quartz ${unique()} vortex plum`)).result!;
    expect(["clarify", "out_of_scope"]).toContain(unanswered.kind);
    expect(Object.keys(unanswered).sort()).toEqual(
      unanswered.kind === "clarify" ? ["kind", "passages"] : ["kind"],
    );
    for (const passage of (unanswered.passages ?? []) as Record<string, unknown>[]) {
      expect(Object.keys(passage).sort()).toEqual(["body", "heading", "href", "title"]);
    }
  });

  it("offers near FAQs; a yes keeps only an offered one, and a no sends it to HR", async () => {
    const browser = await signedInBrowser(await createTestUser("employee", "ask-possible"));
    let posted!: Posted;
    await vi.waitFor(
      async () => {
        posted = await ask(browser, possiblePhrase);
        expect(posted.result?.kind).toBe("possible");
      },
      { timeout: 60_000, interval: 2_000 },
    );
    const offered = (posted.result!.faqs as { id: string }[]).map((faq) => faq.id);
    expect(offered).toEqual(expect.arrayContaining(near.map((faq) => faq.id)));
    expect(offered).not.toContain(forManagers.id);
    expectNoInternals(posted.body);
    const questionId = String(posted.result!.questionId);
    const settle = (fields: Record<string, string>) =>
      post(browser, "settleAction", askPage, { questionId, ...fields });

    expect((await settle({ choice: "answered", faqId: forManagers.id })).result).toEqual({
      kind: "refused",
    });
    // A citations field sent with the choice is never read: the server builds the answer again.
    const forged = JSON.stringify([{ kind: "faq", id: forManagers.id, version: 9 }]);
    expect(
      (await settle({ choice: "answered", faqId: offered[1]!, citations: forged })).result,
    ).toEqual({ kind: "settled", choice: "answered" });
    // What was kept, as the asker's own page reads it back from the store: answered, with an
    // answer that has neither changed nor gone, and nothing of the FAQ the forged field named. This
    // page cannot show which citations were stored (a forged one at a higher version looks the
    // same here), and this suite reaches the store only through the application, so the stored
    // citations themselves are pinned by the data tests of the question service.
    const mine = (await browser.get("/questions")).body;
    // React separates adjacent text with empty comments; they are not part of what is shown.
    const item = mine
      .slice(mine.indexOf(possiblePhrase), mine.indexOf("</li>", mine.indexOf(possiblePhrase)))
      .replace(/<!-- -->/g, "");
    expect(item).toContain("Answered,");
    expect(item).not.toContain("changed");
    expect(item).not.toContain("no longer available");
    expect(mine).not.toContain(`${possiblePhrase} as a manager`);
    // Once a yes settles it, the asker may say whether it answered the question, once.
    expect(
      (await post(browser, "markAction", askPage, { questionId, helpful: "yes" })).result,
    ).toEqual({ kind: "marked", helpful: true });
    expect((await settle({ choice: "sent_to_hr" })).result).toEqual({ kind: "refused" });

    const again = await ask(browser, possiblePhrase);
    expect(again.result?.kind).toBe("possible");
    expect(
      (
        await post(browser, "settleAction", askPage, {
          questionId: String(again.result!.questionId),
          choice: "sent_to_hr",
        })
      ).result,
    ).toEqual({ kind: "settled", choice: "sent_to_hr" });
  });

  it("keeps whether an answer answered it once, refusing a second, a forged id or another member's alike", async () => {
    const asker = await signedInBrowser(await createTestUser("employee", "ask-helpful"));
    const other = await signedInBrowser(await createTestUser("employee", "ask-helpful-other"));
    const answeredFor = async (browser: Browser) => {
      let posted!: Posted;
      await vi.waitFor(
        async () => {
          posted = await ask(browser, answeredPhrase);
          expect(posted.result?.kind).toBe("answered");
        },
        { timeout: 60_000, interval: 2_000 },
      );
      return String(posted.result!.questionId);
    };
    const mark = (
      browser: Browser,
      questionId: string,
      helpful: string,
      from: { origin?: string; site?: string } = {},
    ) => post(browser, "markAction", askPage, { questionId, helpful }, from);

    const yes = await answeredFor(asker);
    const no = await answeredFor(asker);
    const theirs = await answeredFor(other);

    // From another site, before anything is read: the framework refuses another host's Origin,
    // and the action's own check refuses a cross-site post that names this host.
    const foreign = await mark(asker, yes, "yes", {
      origin: "https://evil.example",
      site: "cross-site",
    });
    expect(foreign.status).toBeGreaterThanOrEqual(400);
    expect(foreign.result).toBeNull();
    expect((await mark(asker, yes, "yes", { site: "cross-site" })).result).toEqual({
      kind: "forbidden",
    });
    expect((await mark(asker, yes, "yes")).result).toEqual({ kind: "marked", helpful: true });
    expect((await mark(asker, no, "no")).result).toEqual({ kind: "marked", helpful: false });

    const refusals = [
      await mark(asker, yes, "no"),
      await mark(asker, no, "yes"),
      await mark(asker, randomUUID(), "yes"),
      await mark(asker, "not-a-question", "yes"),
      await mark(asker, theirs, "yes"),
      await mark(asker, yes, "maybe"),
    ];
    for (const refused of refusals) {
      expect(refused.status).toBe(200);
      expect(refused.result).toEqual({ kind: "refused" });
    }
    expectNoInternals(refusals.map((refused) => refused.body).join("\n"));
    // The other member's question was untouched by the forged mark: its asker may still answer.
    expect((await mark(other, theirs, "no")).result).toEqual({ kind: "marked", helpful: false });
  });

  it("leaves no trace of an FAQ only managers read when an employee asks its question", async () => {
    const browser = await signedInBrowser(await createTestUser("employee", "ask-audience"));
    const manager = await signedInBrowser(await createTestUser("manager", "ask-audience"));
    // Once the manager is offered or answered it, the vector index has it.
    await vi.waitFor(
      async () => {
        const seen = (await ask(manager, managersOnlyPhrase)).body;
        expect(seen).toContain(managersOnly.id);
      },
      { timeout: 60_000, interval: 2_000 },
    );
    const logBefore = readFileSync(serverLogPath, "utf8").length;
    const posted = await ask(browser, managersOnlyPhrase);
    expect(["clarify", "out_of_scope"]).toContain(posted.result?.kind);
    const page = (await browser.get(askPage)).body;
    const log = readFileSync(serverLogPath, "utf8").slice(logBefore);
    for (const trace of [
      managersOnly.id,
      `${managersOnlyPhrase}?`,
      `The answer to: ${managersOnlyPhrase}.`,
    ]) {
      expect(posted.body).not.toContain(trace);
      expect(page).not.toContain(trace);
      expect(log).not.toContain(trace);
    }
  });

  it("refuses the ask past the day's limit", async () => {
    const browser = await signedInBrowser(await createTestUser("employee", "ask-limit"));
    for (let count = 0; count < 5; count++) {
      expect((await ask(browser, `Pelican ${unique()} quarry lantern`)).result?.kind).not.toBe(
        "limit",
      );
    }
    expect((await ask(browser, "Pelican quarry lantern once more")).result).toEqual({
      kind: "limit",
      limit: 5,
    });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
