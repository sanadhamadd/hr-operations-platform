import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { freshChallengePath } from "@/lib/auth/two-factor";

import { passFreshChallenge } from "./factor-trust";
import {
  agedSession,
  appUrl,
  authAccountEmails,
  Browser,
  createTestUser,
  deleteTestUsers,
  enrolledFactorOf,
  expectNoCredentialLeaks,
  signedInBrowser,
  stores,
  type TestUser,
} from "./support";

/*
 * Forms and requests over HTTP, against the built application: a leave request from the catalog
 * through a draft, a submit, the manager's approval and HR's approval to the requester seeing it
 * approved; a stale tab's submit refused; slugs and ids outside the allowlist answered as not
 * found; a forged decision on one's own request refused; a requester withdrawing their own
 * request; a leaver's request closed by HR; an address change that no manager ever sees, closed
 * by HR once recorded; HR's actions kept from a session without a recent code and from a
 * manager; and an HR member who manages the requester deciding the manager step only with a
 * recent code, and never the HR step after it. Every post is the body the page's own form
 * sends, and no answer, note or reason posted here reaches the server's log.
 *
 * A manager step skipped because no manager can decide it, and the HR step kept from whoever
 * skipped it, are left to the data tests: the product never lets that state arise over HTTP, as
 * disabling or terminating a manager hands their reports to someone else first.
 */

const unique = () => randomUUID().slice(0, 8);
/**
 * The shortest fresh-code window of HR's request actions, in seconds. Written here rather than
 * imported: the module that defines it is server-only, and it would load before ./support mocks
 * that marker.
 */
const requestFreshSeconds = 300;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Where each action lives, by its exported name: the employee's and HR's request pages. */
const actionFiles: Record<string, string> = {
  saveDraftAction: "src/app/(employee)/forms/actions.ts",
  decideManagerStepAction: "src/app/(employee)/approvals/actions.ts",
  decideHrStepAction: "src/app/admin/requests/actions.ts",
  skipManagerStepAction: "src/app/admin/requests/actions.ts",
  closeRequestAction: "src/app/admin/requests/actions.ts",
  withdrawRequestAction: "src/app/(employee)/requests/actions.ts",
  changeManagerAction: "src/app/admin/people/actions.ts",
  terminateAction: "src/app/admin/people/actions.ts",
};

/** The built application's id for each action above. */
const actionIds = (() => {
  const manifest = JSON.parse(
    readFileSync(join(process.cwd(), ".next/server/server-reference-manifest.json"), "utf8"),
  ) as { node: Record<string, { filename?: string; exportedName?: string }> };
  const ids = new Map<string, string>();
  for (const [id, entry] of Object.entries(manifest.node)) {
    const name = entry.exportedName;
    if (name && entry.filename && actionFiles[name] === entry.filename) ids.set(name, id);
  }
  return ids;
})();

/** The reply encoder Next.js ships for its own client, so a post is the body a form sends. */
const { encodeReply } = createRequire(import.meta.url)(
  "next/dist/compiled/react-server-dom-turbopack/client.node",
) as { encodeReply: (value: unknown) => Promise<FormData | string> };

type Posted = {
  status: number;
  kind: string | null;
  result: Record<string, unknown> | null;
  /** Where the action sent the browser, when it redirected. */
  redirect: string | null;
};

/**
 * An action's result. The reply's first row names it ("a"), usually as a reference to a later row
 * ("$@1"), so it is read from that row; a page the action revalidated follows in other rows and
 * may hold objects of its own with a "kind". A reply without that row falls back to the first
 * `{"kind":…}` object.
 */
function resultOf(body: string): Record<string, unknown> | null {
  const rows = new Map<string, string>();
  for (const line of body.split("\n")) {
    const row = /^([0-9a-f]+):(.*)$/.exec(line);
    if (row) rows.set(row[1]!, row[2]!);
  }
  const parsed = (text: string | undefined): unknown => {
    try {
      return text === undefined ? undefined : JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  let value = (parsed(rows.get("0")) as { a?: unknown } | undefined)?.a;
  for (let hops = 0; typeof value === "string" && value.startsWith("$@") && hops < 4; hops += 1) {
    value = parsed(rows.get(value.slice(2)));
  }
  if (value && typeof value === "object" && !Array.isArray(value) && "kind" in value) {
    return value as Record<string, unknown>;
  }
  return firstKindIn(body);
}

/** The first `{"kind":…}` object in a reply, read whole, nested objects included. */
function firstKindIn(body: string): Record<string, unknown> | null {
  const start = body.indexOf('{"kind":');
  if (start < 0) return null;
  let depth = 0;
  let quoted = false;
  for (let at = start; at < body.length; at += 1) {
    const char = body[at];
    if (quoted) {
      if (char === "\\") at += 1;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{") depth += 1;
    else if (char === "}" && (depth -= 1) === 0) {
      return JSON.parse(body.slice(start, at + 1)) as Record<string, unknown>;
    }
  }
  return null;
}

/** Posts an action as useActionState does: the previous state and the form, to its page. */
async function post(
  browser: Browser,
  action: string,
  page: string,
  fields: Record<string, string>,
): Promise<Posted> {
  const id = actionIds.get(action);
  if (!id) throw new Error(`The build has no ${action}.`);
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  const origin = new URL(appUrl).origin;
  const response = await browser.request(page, {
    method: "POST",
    headers: {
      "next-action": id,
      accept: "text/x-component",
      origin,
      "sec-fetch-site": "same-origin",
    },
    body: await encodeReply([null, form]),
  });
  // A redirect from an action comes back as a header naming the target, then ";push" or ";replace".
  const target = response.headers.get("x-action-redirect") ?? response.location;
  const result = resultOf(response.body);
  return {
    status: response.status,
    kind: (result?.kind as string) ?? null,
    result,
    redirect: target ? target.split(";")[0]! : null,
  };
}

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
/** The page's main content, without the scripts that carry the page's data for the client. */
const main = (html: string) =>
  html
    .slice(html.indexOf("<main"), html.indexOf("</main>"))
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replaceAll("<!-- -->", "");

/**
 * A list page's main content, after checking it rendered its own title: a check that something is
 * missing from it then can't pass on an empty or wrong page.
 */
async function listOf(who: Member, path: string, title: string): Promise<string> {
  const html = main(await pageOf(who, path));
  expect(html, path).toMatch(new RegExp(`<h1[^>]*>${title}</h1>`));
  return html;
}

/** Every answer, note and reason posted here; none may reach the server's log. */
const posted: string[] = [];
const remember = (text: string) => {
  posted.push(text);
  return text;
};

/** A UTC day this many days from today, as a date field posts it. */
const day = (fromToday: number) =>
  new Date(Date.now() + fromToday * 86_400_000).toISOString().slice(0, 10);

type Member = { user: TestUser; browser: Browser; personId: string };

async function member(role: "employee" | "manager" | "hr", label: string): Promise<Member> {
  const user = await createTestUser(role, label);
  const person = await stores.provisioner.findPerson({ workEmail: user.email });
  if (!person) throw new Error("The account's person is missing.");
  return { user, browser: await signedInBrowser(user), personId: person.personId };
}

/** A page as this member sees it, which must open. */
async function pageOf({ browser }: Member, path: string): Promise<string> {
  const page = await browser.get(path);
  expect(page.status, path).toBe(200);
  return page.body;
}

/** A recent code for an HR member, so a change behind the fresh-code gate goes through. */
async function freshCode({ user, browser }: Member, page: string) {
  await passFreshChallenge(browser, enrolledFactorOf(user), {
    challenge: freshChallengePath(page),
    returnTo: page,
  });
}

/** Makes `manager` the person's manager, as an HR member who manages people does on its page. */
async function setManager(hr: Member, personId: string, manager: Member) {
  const page = `/admin/people/${personId}/status`;
  const html = await pageOf(hr, `${page}?manager=${manager.personId}`);
  await freshCode(hr, page);
  const moved = await post(hr.browser, "changeManagerAction", page, {
    id: personId,
    version: fieldOn(html, "version")!,
    managerId: manager.personId,
  });
  expect(moved.kind, JSON.stringify(moved.result)).toBe("ok");
}

/** The leave form's answers, as its fields post them. */
const leaveAnswers = (note: string) => ({
  "answer.leaveType": "annual",
  "answer.dates.start": day(14),
  "answer.dates.end": day(16),
  "answer.note": remember(note),
});

/** Saves a draft of a form from its page and returns the draft's version. */
async function saveDraft(who: Member, slug: string, answers: Record<string, string>) {
  const page = `/forms/${slug}`;
  const html = await pageOf(who, page);
  const saved = await post(who.browser, "saveDraftAction", page, {
    slug,
    formVersionId: fieldOn(html, "formVersionId")!,
    version: fieldOn(html, "version") ?? "",
    intent: "save",
    ...answers,
  });
  expect(saved.kind, JSON.stringify(saved.result)).toBe("saved");
  return { html, version: String((saved.result!.draft as { version: number }).version) };
}

/** Saves and submits from the form's page; returns the new request's id. */
async function submit(who: Member, slug: string, answers: Record<string, string>) {
  const { html, version } = await saveDraft(who, slug, answers);
  const sent = await post(who.browser, "saveDraftAction", `/forms/${slug}`, {
    slug,
    formVersionId: fieldOn(html, "formVersionId")!,
    version,
    intent: "submit",
    ...answers,
  });
  expect(sent.redirect, JSON.stringify(sent.result)).toMatch(/^\/requests\/[0-9a-f-]{36}$/);
  return sent.redirect!.slice("/requests/".length);
}

/** The binding a decision page's form posts: the request as the page showed it. */
function bindingOn(html: string) {
  const binding = {
    id: fieldOn(html, "id"),
    version: fieldOn(html, "version"),
    stepIndex: fieldOn(html, "stepIndex"),
    stepKind: fieldOn(html, "stepKind"),
  };
  for (const [name, value] of Object.entries(binding)) expect(value, name).not.toBeNull();
  return binding as Record<keyof typeof binding, string>;
}

/** The requester's own view of a request: the state line and the steps, as text. */
async function requesterSees(requester: Member, id: string) {
  return main(await pageOf(requester, `/requests/${id}`));
}

let requester: Member;
let colleague: Member;
let manager: Member;
let hr: Member;

/** The Auth accounts before this file made any; it must leave none of its own behind. */
let accountsBefore: string[] = [];
/** Where this file's part of the server log starts; the log check reads only what follows. */
let logStart = 0;
/** Set once the leaver's test has made the refusal the log check relies on. */
let staleTerminateLogged = false;

beforeAll(async () => {
  logStart = readFileSync(inject("serverLogPath"), "utf8").length;
  accountsBefore = await authAccountEmails();
  // One account after another, as the other files make them.
  requester = await member("employee", "forms-requester");
  colleague = await member("employee", "forms-colleague");
  manager = await member("manager", "forms-manager");
  hr = await member("hr", "forms-hr");
  await setManager(hr, requester.personId, manager);
}, 300_000);

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
  // Every account made here, the members made inside tests included, is gone after the run.
  const before = new Set(accountsBefore);
  expect((await authAccountEmails()).filter((email) => !before.has(email))).toEqual([]);
});

describe("a leave request, end to end", { timeout: 300_000 }, () => {
  let requestId: string;

  it("is found in the catalog, saved as a draft, and refused from a stale tab", async () => {
    const catalog = main(await pageOf(requester, "/forms"));
    expect(catalog).toContain("Leave request");
    expect(catalog).toContain('href="/forms/leave-request"');

    const first = await saveDraft(requester, "leave-request", leaveAnswers("First words"));
    // Another tab, with the same session, saves over the draft.
    const otherTab = requester.browser.clone();
    const second = await post(otherTab, "saveDraftAction", "/forms/leave-request", {
      slug: "leave-request",
      formVersionId: fieldOn(first.html, "formVersionId")!,
      version: first.version,
      intent: "save",
      ...leaveAnswers("Second words"),
    });
    expect(second.kind, JSON.stringify(second.result)).toBe("saved");
    // The first tab still holds the old version: its submit is refused and nothing is sent.
    const stale = await post(requester.browser, "saveDraftAction", "/forms/leave-request", {
      slug: "leave-request",
      formVersionId: fieldOn(first.html, "formVersionId")!,
      version: first.version,
      intent: "submit",
      ...leaveAnswers("Stale words"),
    });
    expect(stale.kind).toBe("conflict");
    expect(stale.redirect).toBeNull();
    const list = await listOf(requester, "/requests", "My Requests");
    expect(list).toMatch(/You haven(?:'|&#x27;)t submitted any requests yet\./);
    expect(list).not.toContain("Leave request");
  });

  it("is submitted, and waits for the manager", async () => {
    // Markup is refused by the form itself (a unit test's case); these characters are allowed and
    // must still be escaped wherever the answer is shown.
    requestId = await submit(requester, "leave-request", leaveAnswers(`A & B "quoted"`));
    const shown = await requesterSees(requester, requestId);
    expect(shown).toContain("Waiting for your manager");
    expect(shown).toContain("A &amp; B &quot;quoted&quot;");
    expect(main(await pageOf(requester, "/requests"))).toContain(`/requests/${requestId}`);
  });

  it("is not found for a colleague, and a forged decision on it by the requester is refused", async () => {
    const page = await colleague.browser.get(`/requests/${requestId}`);
    expect(page.status).toBe(404);
    expect(page.body).not.toContain("A &amp; B");
    // The requester can't open the decision page, so the binding is forged from what they know.
    expect((await requester.browser.get(`/approvals/${requestId}`)).status).toBe(404);
    // Posted to the decision page, which imports the action, so the refusal is the action's own.
    const forged = await post(
      requester.browser,
      "decideManagerStepAction",
      `/approvals/${requestId}`,
      {
        id: requestId,
        version: "1",
        stepIndex: "0",
        stepKind: "manager",
        outcome: "approved",
        note: "",
      },
    );
    // forbidden is also what a post with the wrong origin headers gets; the manager's ok through the
    // same post() helper, in the approval test below, rules that out: this refusal is the service's.
    expect(forged.kind).toBe("forbidden");
    expect(await requesterSees(requester, requestId)).toContain("Waiting for your manager");
  });

  it("is not withdrawn by another member, who is told it doesn't exist", async () => {
    // Posted to the request page, which imports the action; the page itself is not found to them.
    const forged = await post(
      colleague.browser,
      "withdrawRequestAction",
      `/requests/${requestId}`,
      {
        requestId,
        version: "1",
      },
    );
    expect(forged.kind).toBe("not_found");
    expect(forged.redirect).toBeNull();
    const shown = await requesterSees(requester, requestId);
    expect(shown).toContain("Waiting for your manager");
    expect(shown).toContain("Withdraw this request");
  });

  it("is approved by the manager, then waits for HR", async () => {
    expect(main(await pageOf(manager, "/approvals"))).toContain(`/approvals/${requestId}`);
    const page = `/approvals/${requestId}`;
    const html = await pageOf(manager, page);
    expect(main(html)).toContain("A &amp; B &quot;quoted&quot;");
    const decided = await post(manager.browser, "decideManagerStepAction", page, {
      ...bindingOn(html),
      outcome: "approved",
      note: remember("Enjoy the trip."),
    });
    expect(decided.kind, JSON.stringify(decided.result)).toBe("ok");
    // The same post again (a double click, a retried request) is the same decision: it succeeds
    // and changes nothing. A different outcome from the same stale page is already decided.
    const again = await post(manager.browser, "decideManagerStepAction", page, {
      ...bindingOn(html),
      outcome: "approved",
      note: "Enjoy the trip.",
    });
    expect(again.kind, JSON.stringify(again.result)).toBe("ok");
    const changedMind = await post(manager.browser, "decideManagerStepAction", page, {
      ...bindingOn(html),
      outcome: "rejected",
      note: remember("On second thoughts, no."),
    });
    expect(changedMind.kind).toBe("already_decided");
    expect(await requesterSees(requester, requestId)).toContain("Waiting for HR");
    expect(await listOf(manager, "/approvals", "Approvals")).not.toContain(
      `/approvals/${requestId}`,
    );
  });

  it("is approved by HR, and the requester sees it approved", async () => {
    expect(main(await pageOf(hr, "/admin/requests"))).toContain(`/admin/requests/${requestId}`);
    const page = `/admin/requests/${requestId}`;
    // The page shows HR's forms only with a recent code, so the code comes before the page is read.
    await freshCode(hr, page);
    const html = await pageOf(hr, page);
    const decided = await post(hr.browser, "decideHrStepAction", page, {
      ...bindingOn(html),
      outcome: "approved",
      note: "",
    });
    expect(decided.kind, JSON.stringify(decided.result)).toBe("ok");

    const shown = await requesterSees(requester, requestId);
    expect(shown).toMatch(/Approved, \d{1,2} \w+ \d{4}/);
    expect(shown).toContain("Note: Enjoy the trip.");
    expect(shown).not.toContain("On second thoughts");
    expect(shown).not.toContain("Deciding now");
    expect(await listOf(hr, "/admin/requests", "Requests")).not.toContain(
      `/admin/requests/${requestId}`,
    );
  });
});

describe("the allowlist over HTTP", { timeout: 120_000 }, () => {
  it.each([
    ["an unknown slug", "/forms/no-such-form"],
    ["a path-shaped slug", "/forms/..%2Fadmin"],
    ["a slug in capitals", "/forms/Leave-Request"],
    ["a request id that is not a UUID", "/requests/not-an-id"],
    ["a request that does not exist", `/requests/${randomUUID()}`],
  ])("answers %s as not found", async (_case, path) => {
    const page = await requester.browser.get(path);
    expect(page.status, path).toBe(404);
  });

  it("refuses a save with a forged form version, and ignores a forged form id", async () => {
    const html = await pageOf(requester, "/forms/equipment-request");
    const forged = await post(requester.browser, "saveDraftAction", "/forms/equipment-request", {
      slug: "equipment-request",
      formVersionId: "507f1f77bcf86cd799439011",
      version: fieldOn(html, "version") ?? "",
      intent: "save",
    });
    expect(forged.kind).toBe("form_changed");
    // The form is read from the slug alone: an unknown slug is not found, whatever ids are posted.
    const unknown = await post(requester.browser, "saveDraftAction", "/forms/equipment-request", {
      slug: "no-such-form",
      formId: "507f1f77bcf86cd799439011",
      formVersionId: fieldOn(html, "formVersionId")!,
      version: "",
      intent: "save",
    });
    expect(unknown.kind).toBe("not_found");
  });
});

describe("a requester's own withdraw", { timeout: 180_000 }, () => {
  it("ends their request from its page, and offers it no longer", async () => {
    const id = await submit(requester, "leave-request", leaveAnswers("Plans changed"));
    const page = `/requests/${id}`;
    const html = await pageOf(requester, page);
    expect(main(html)).toContain("Withdraw this request");
    expect(await listOf(manager, "/approvals", "Approvals")).toContain(`/approvals/${id}`);
    const withdrawn = await post(requester.browser, "withdrawRequestAction", page, {
      requestId: fieldOn(html, "requestId")!,
      version: fieldOn(html, "version")!,
    });
    expect(withdrawn.redirect, JSON.stringify(withdrawn.result)).toBe(page);
    const shown = await requesterSees(requester, id);
    expect(shown).toMatch(/Withdrawn by you, \d{1,2} \w+ \d{4}/);
    expect(shown).not.toContain("Withdraw this request");
    // Nobody is left to decide it.
    expect(await listOf(manager, "/approvals", "Approvals")).not.toContain(`/approvals/${id}`);
  });
});

describe("a leaver's request", { timeout: 300_000 }, () => {
  it("leaves their manager's queue, is flagged to HR, and is closed by HR with a reason", async () => {
    const leaver = await member("employee", `forms-leaver-${unique()}`);
    await setManager(hr, leaver.personId, manager);
    const id = await submit(leaver, "leave-request", leaveAnswers("Moving house"));
    expect(main(await pageOf(manager, "/approvals"))).toContain(`/approvals/${id}`);

    // HR terminates them on their People page, as the product does; they manage nobody.
    const status = `/admin/people/${leaver.personId}/status`;
    const statusHtml = await pageOf(hr, status);
    await freshCode(hr, status);
    // A terminate at a version the record has moved past is refused and logged: the log check's
    // proof that it reads the log this run writes.
    const stale = await post(hr.browser, "terminateAction", status, {
      id: leaver.personId,
      version: String(Number(fieldOn(statusHtml, "version")) + 1),
      leftOn: day(0),
    });
    expect(stale.kind, JSON.stringify(stale.result)).toBe("conflict");
    staleTerminateLogged = true;
    const terminated = await post(hr.browser, "terminateAction", status, {
      id: leaver.personId,
      version: fieldOn(statusHtml, "version")!,
      leftOn: day(0),
    });
    expect(terminated.kind, JSON.stringify(terminated.result)).toBe("ok");

    // Their manager no longer sees it; HR's queue says what to do.
    expect(await listOf(manager, "/approvals", "Approvals")).not.toContain(`/approvals/${id}`);
    expect((await manager.browser.get(`/approvals/${id}`)).status).toBe(404);
    const queue = main(await pageOf(hr, "/admin/requests"));
    expect(queue).toContain(`/admin/requests/${id}`);
    // At the manager step a leaver's request can only be closed.
    expect(queue).toContain("They have left: close it");

    const page = `/admin/requests/${id}`;
    expect(main(await pageOf(hr, page))).toContain(
      "They have left the organisation. Only HR can end this request, by closing it.",
    );
    // The code entered on the status page is still within the 300-second window.
    const html = await pageOf(hr, page);
    const closed = await post(hr.browser, "closeRequestAction", page, {
      ...bindingOn(html),
      reason: remember("They have left; nothing to approve."),
    });
    expect(closed.kind, JSON.stringify(closed.result)).toBe("ok");

    const after = main(await pageOf(hr, page));
    expect(after).toMatch(/Closed by HR, \d{1,2} \w+ \d{4}/);
    expect(after).toContain("Reason: They have left; nothing to approve.");
    expect(await listOf(hr, "/admin/requests", "Requests")).not.toContain(`/admin/requests/${id}`);
  });
});

describe("an address change", { timeout: 180_000 }, () => {
  it("goes to HR alone: no manager sees it, and HR is pointed to the People page", async () => {
    const street = remember(`${unique()} Example Street`);
    const id = await submit(requester, "address-change", {
      "answer.line1": street,
      "answer.city": "Testville",
      "answer.postcode": "T35 7NG",
      "answer.country": "Exampleland",
      "answer.effectiveFrom": day(7),
      "answer.confirmed": "on",
    });
    expect(uuidPattern.test(id)).toBe(true);
    expect(await requesterSees(requester, id)).toContain("Waiting for HR");

    // The requester's own manager: not in their queue, and the page is not found.
    expect(await listOf(manager, "/approvals", "Approvals")).not.toContain(id);
    const page = await manager.browser.get(`/approvals/${id}`);
    expect(page.status).toBe(404);
    expect(page.body).not.toContain(street);

    const hrPage = `/admin/requests/${id}`;
    const html = main(await pageOf(hr, hrPage));
    expect(html).toContain(street);
    expect(html).toContain(`href="/admin/people/${requester.personId}"`);
    expect(html).toContain("Open their People record");

    // Once the record is changed, HR closes the request, and nothing is left waiting.
    await freshCode(hr, hrPage);
    const closed = await post(hr.browser, "closeRequestAction", hrPage, {
      ...bindingOn(await pageOf(hr, hrPage)),
      reason: remember("Recorded on their People record."),
    });
    expect(closed.kind, JSON.stringify(closed.result)).toBe("ok");
    const shown = await requesterSees(requester, id);
    expect(shown).toMatch(/Closed by HR, /);
    expect(shown).toContain("Reason: Recorded on their People record.");
  });
});

describe("an HR action without a recent code", { timeout: 420_000 }, () => {
  it("shows no form and answers reauthenticate until a code is entered, and is forbidden to a manager", async () => {
    const id = await submit(requester, "address-change", {
      "answer.line1": remember(`${unique()} Gate Street`),
      "answer.city": remember("Gatetown"),
      "answer.postcode": remember("G4 7ET"),
      "answer.country": remember("Gateland"),
      "answer.effectiveFrom": day(7),
      "answer.confirmed": "on",
    });
    const page = `/admin/requests/${id}`;
    const binding = {
      id,
      version: "1",
      stepIndex: "0",
      stepKind: "hr",
      outcome: "approved",
      note: "",
    };
    // An HR session whose code is past the shortest window, made at the start of the suite.
    const aged = await agedSession("requests", requestFreshSeconds);
    const shown = await aged.browser.get(page);
    expect(shown.status).toBe(200);
    expect(main(shown.body)).toContain("Enter a code to act on this request");
    expect(fieldOn(shown.body, "version")).toBeNull();

    const refused = await post(aged.browser, "decideHrStepAction", page, binding);
    expect(refused.kind, JSON.stringify(refused.result)).toBe("reauthenticate");
    expect(refused.result!.to).toBe(freshChallengePath(page));
    const forbidden = await post(manager.browser, "decideHrStepAction", page, binding);
    expect(forbidden.kind, JSON.stringify(forbidden.result)).toBe("forbidden");
    expect(await requesterSees(requester, id)).toContain("Waiting for HR");

    // With a code entered now, the same session's decision goes through: the refusal was about
    // the code's age alone. The factor was last used at the start of the suite, so the next code
    // needs no wait for a new step.
    await passFreshChallenge(aged.browser, aged.factor, {
      challenge: freshChallengePath(page),
      returnTo: page,
    });
    const fresh = await aged.browser.get(page);
    expect(fresh.status).toBe(200);
    expect(main(fresh.body)).not.toContain("Enter a code to act on this request");
    const decided = await post(aged.browser, "decideHrStepAction", page, {
      ...bindingOn(fresh.body),
      outcome: "approved",
      note: "",
    });
    expect(decided.kind, JSON.stringify(decided.result)).toBe("ok");
    expect(await requesterSees(requester, id)).toMatch(/Approved, \d{1,2} \w+ \d{4}/);
  });
});

describe("an HR member who is also the requester's manager", { timeout: 420_000 }, () => {
  it("needs a recent code to decide the manager step, then can't decide the HR step", async () => {
    // An HR session whose code is past the window, made at the start of the suite, and an
    // employee who reports to that HR member. The move is made by the other HR member, so this
    // session's factor is first used for the code below.
    const aged = await agedSession("hrManager", requestFreshSeconds);
    const agedPerson = await stores.provisioner.findPerson({ workEmail: aged.user.email });
    if (!agedPerson) throw new Error("The aged account's person is missing.");
    const report = await member("employee", "forms-hr-report");
    await setManager(hr, report.personId, { personId: agedPerson.personId } as Member);
    const id = await submit(report, "leave-request", leaveAnswers("Leave for the HR manager"));
    expect(await requesterSees(report, id)).toContain("Waiting for your manager");

    const page = `/approvals/${id}`;
    const queue = await aged.browser.get("/approvals");
    expect(queue.status).toBe(200);
    expect(main(queue.body)).toContain(`/approvals/${id}`);

    // Without a recent code: the page asks for one and shows no field.
    const shown = await aged.browser.get(page);
    expect(shown.status).toBe(200);
    expect(main(shown.body)).toContain("Enter a code to act on this request");
    expect(shown.body).toContain(`href="${freshChallengePath(page).replaceAll("&", "&amp;")}"`);
    expect(fieldOn(shown.body, "version")).toBeNull();
    expect(shown.body).not.toContain('data-action="decide"');

    // A post forged from what the page would have bound is sent for a code, and writes nothing.
    const refused = await post(aged.browser, "decideManagerStepAction", page, {
      id,
      version: "1",
      stepIndex: "0",
      stepKind: "manager",
      outcome: "approved",
      note: remember("Approved without a code"),
    });
    expect(refused.kind, JSON.stringify(refused.result)).toBe("reauthenticate");
    expect(refused.result!.to).toBe(freshChallengePath(page));
    const untouched = await requesterSees(report, id);
    expect(untouched).toContain("Waiting for your manager");
    expect(untouched).not.toContain("Approved without a code");

    // With a code entered now, the page offers the decision; the request is still at version 1,
    // so the refused post changed nothing. The factor was last used when the suite began, so the
    // next code needs no wait for a new step.
    await passFreshChallenge(aged.browser, aged.factor, {
      challenge: freshChallengePath(page),
      returnTo: page,
    });
    const fresh = await aged.browser.get(page);
    expect(fresh.status).toBe(200);
    expect(main(fresh.body)).not.toContain("Enter a code to act on this request");
    const binding = bindingOn(fresh.body);
    expect(binding).toEqual({ id, version: "1", stepIndex: "0", stepKind: "manager" });
    const decided = await post(aged.browser, "decideManagerStepAction", page, {
      ...binding,
      outcome: "approved",
      note: remember("Approved by the HR manager"),
    });
    expect(decided.kind, JSON.stringify(decided.result)).toBe("ok");
    expect(await requesterSees(report, id)).toContain("Waiting for HR");

    // Whoever decided the manager step can't decide the HR step, even with a recent code: the
    // page offers them no decision (only the close any HR member may make), and a decision forged
    // from the binding that close form shows is refused, with nothing written.
    const hrPage = `/admin/requests/${id}`;
    const hrView = await aged.browser.get(hrPage);
    expect(hrView.status).toBe(200);
    expect(main(hrView.body)).not.toContain("Enter a code to act on this request");
    expect(hrView.body).not.toContain('data-action="decide"');
    expect(hrView.body).toContain('data-action="close"');
    const hrBinding = bindingOn(hrView.body);
    expect(hrBinding).toMatchObject({ id, stepIndex: "1", stepKind: "hr" });
    const forged = await post(aged.browser, "decideHrStepAction", hrPage, {
      ...hrBinding,
      outcome: "approved",
      note: remember("Approved twice by one person"),
    });
    expect(forged.kind, JSON.stringify(forged.result)).toBe("forbidden");
    const waiting = await requesterSees(report, id);
    expect(waiting).toContain("Waiting for HR");
    expect(waiting).not.toContain("Approved twice by one person");

    // Another HR member still can, from the same version: the refusal was about the person, not
    // the step, and wrote nothing.
    await freshCode(hr, hrPage);
    const other = await pageOf(hr, hrPage);
    expect(bindingOn(other)).toEqual(hrBinding);
    const approved = await post(hr.browser, "decideHrStepAction", hrPage, {
      ...bindingOn(other),
      outcome: "approved",
      note: "",
    });
    expect(approved.kind, JSON.stringify(approved.result)).toBe("ok");
    expect(await requesterSees(report, id)).toMatch(/Approved, \d{1,2} \w+ \d{4}/);
  });
});

describe("a forged reject, skip or close of one's own request", { timeout: 420_000 }, () => {
  it("refuses the requester's own reject, and their manager rejects from the same version", async () => {
    const id = await submit(requester, "leave-request", leaveAnswers("Reject my own"));
    const page = `/approvals/${id}`;
    const forged = await post(requester.browser, "decideManagerStepAction", page, {
      id,
      version: "1",
      stepIndex: "0",
      stepKind: "manager",
      outcome: "rejected",
      note: remember("Rejected by myself"),
    });
    expect(forged.kind, JSON.stringify(forged.result)).toBe("forbidden");
    const untouched = await requesterSees(requester, id);
    expect(untouched).toContain("Waiting for your manager");
    expect(untouched).not.toContain("Rejected by myself");

    // The manager's reject at that version goes through: the refusal was about who posted it.
    const html = await pageOf(manager, page);
    expect(bindingOn(html)).toEqual({ id, version: "1", stepIndex: "0", stepKind: "manager" });
    const rejected = await post(manager.browser, "decideManagerStepAction", page, {
      ...bindingOn(html),
      outcome: "rejected",
      // A reject needs a reason.
      note: remember("Not this week, from the manager"),
    });
    expect(rejected.kind, JSON.stringify(rejected.result)).toBe("ok");
    expect(await requesterSees(requester, id)).toMatch(/Rejected, \d{1,2} \w+ \d{4}/);
  });

  it("refuses an HR member's skip and close of their own request, even with a recent code", async () => {
    const hrRequester = await member("hr", `forms-hr-requester-${unique()}`);
    await setManager(hr, hrRequester.personId, manager);
    const id = await submit(hrRequester, "leave-request", leaveAnswers("My own leave, as HR"));
    const page = `/admin/requests/${id}`;
    // With a recent code, so the refusals are the service's, not the fresh-code gate's.
    await freshCode(hrRequester, page);
    const binding = { id, version: "1", stepIndex: "0", stepKind: "manager" };
    const skipped = await post(hrRequester.browser, "skipManagerStepAction", page, {
      ...binding,
      reason: remember("Skipping my own manager"),
    });
    expect(skipped.kind, JSON.stringify(skipped.result)).toBe("forbidden");
    const closed = await post(hrRequester.browser, "closeRequestAction", page, {
      ...binding,
      reason: remember("Closing my own request"),
    });
    expect(closed.kind, JSON.stringify(closed.result)).toBe("forbidden");
    const untouched = await requesterSees(hrRequester, id);
    expect(untouched).toContain("Waiting for your manager");
    expect(untouched).not.toContain("Skipping my own manager");
    expect(untouched).not.toContain("Closing my own request");

    // Another HR member closes it from the same version: the refusals were about the person.
    await freshCode(hr, page);
    const other = await pageOf(hr, page);
    expect(bindingOn(other)).toEqual(binding);
    const byOther = await post(hr.browser, "closeRequestAction", page, {
      ...bindingOn(other),
      reason: remember("Closed by another HR member."),
    });
    expect(byOther.kind, JSON.stringify(byOther.result)).toBe("ok");
    expect(await requesterSees(hrRequester, id)).toMatch(/Closed by HR, /);
  });
});

/** Runs the form command against this suite's database: `retire <slug>` or `reactivate <slug>`. */
function formsCommand(...args: string[]) {
  execFileSync("npm", ["run", "--silent", "data:forms", "--", ...args], {
    env: {
      ...process.env,
      MONGODB_DATABASE: inject("mongoDatabase"),
      MONGODB_FORMS_URL: inject("formsUrl"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("what a member can't open, over HTTP", { timeout: 180_000 }, () => {
  it("answers a retired form as not found, to its page, the catalog and a save or submit of its own id", async () => {
    const slug = "equipment-request";
    const page = `/forms/${slug}`;
    const html = await pageOf(requester, page);
    expect(main(await pageOf(requester, "/forms"))).toContain(`href="${page}"`);
    // The form's own ids, as its page held them: the not found must come from the retire.
    const forgedPost = (intent: string) =>
      post(requester.browser, "saveDraftAction", page, {
        slug,
        formId: fieldOn(html, "formId")!,
        formVersionId: fieldOn(html, "formVersionId")!,
        version: "",
        intent,
      });
    // The retire is inside the try, so a retire that fails partway is still undone. Should the
    // reactivate fail too, both errors are reported, the test's first.
    let failure: { error: unknown } | undefined;
    try {
      formsCommand("retire", slug);
      expect((await requester.browser.get(page)).status).toBe(404);
      expect(main(await pageOf(requester, "/forms"))).not.toContain(`href="${page}"`);
      for (const intent of ["save", "submit"]) {
        const refused = await forgedPost(intent);
        expect(refused.kind, intent).toBe("not_found");
        expect(refused.redirect, intent).toBeNull();
      }
    } catch (error) {
      failure = { error };
    }
    try {
      formsCommand("reactivate", slug);
    } catch (error) {
      if (!failure) throw error;
      throw new AggregateError(
        [failure.error, error],
        `The retired-form test failed, and ${slug} could not be made active again.`,
      );
    }
    if (failure) throw failure.error;
    // Made active again, it opens: the not found above was the retire's.
    expect((await requester.browser.get(page)).status).toBe(200);
  });

  it("answers a submit for an unknown slug as not found, even with a real form's id posted", async () => {
    // Posted to leave request's page, but the action reads the form from the posted slug field: the
    // unknown slug is what's tested. Leave request's real ids go with it, so an action that trusted
    // the posted id would act on that form.
    const html = await pageOf(requester, "/forms/leave-request");
    const formId = fieldOn(html, "formId");
    expect(formId).toMatch(/^[0-9a-f]{24}$/);
    const refused = await post(requester.browser, "saveDraftAction", "/forms/leave-request", {
      slug: "no-such-form",
      formId: formId!,
      formVersionId: fieldOn(html, "formVersionId")!,
      version: "",
      intent: "submit",
    });
    expect(refused.kind).toBe("not_found");
    expect(refused.redirect).toBeNull();
  });

  it.each([
    ["a manager's decision page", "manager", "/approvals/not-an-id"],
    ["a manager's decision page", "manager", "/approvals/..%2Fadmin"],
    ["a manager's decision page", "manager", `/approvals/${randomUUID()}`],
    ["HR's request page", "hr", "/admin/requests/not-an-id"],
    ["HR's request page", "hr", "/admin/requests/..%2Fadmin"],
    ["HR's request page", "hr", `/admin/requests/${randomUUID()}`],
  ])(
    "answers %s for an id that is not a request as not found (%s, %s)",
    async (_page, who, path) => {
      const viewer = who === "hr" ? hr : manager;
      expect((await viewer.browser.get(path)).status, path).toBe(404);
    },
  );
});

describe("two tabs on one draft", { timeout: 180_000 }, () => {
  it("keeps the other tab's save after a conflict, and nothing from the stale tab", async () => {
    // The colleague has no draft of this form, so the draft is this test's alone.
    const first = await saveDraft(colleague, "leave-request", leaveAnswers("Words from tab one"));
    const otherTab = colleague.browser.clone();
    const second = await post(otherTab, "saveDraftAction", "/forms/leave-request", {
      slug: "leave-request",
      formVersionId: fieldOn(first.html, "formVersionId")!,
      version: first.version,
      intent: "save",
      ...leaveAnswers("Words from tab two"),
    });
    expect(second.kind, JSON.stringify(second.result)).toBe("saved");
    const kept = String((second.result!.draft as { version: number }).version);
    // The first tab still holds the old version: its save and its submit are both refused.
    for (const intent of ["save", "submit"]) {
      const stale = await post(colleague.browser, "saveDraftAction", "/forms/leave-request", {
        slug: "leave-request",
        formVersionId: fieldOn(first.html, "formVersionId")!,
        version: first.version,
        intent,
        ...leaveAnswers(`Stale words to ${intent}`),
      });
      expect(stale.kind, intent).toBe("conflict");
      expect(stale.redirect, intent).toBeNull();
    }
    // The draft is tab two's, at tab two's version.
    const reopened = await pageOf(colleague, "/forms/leave-request");
    expect(fieldOn(reopened, "version")).toBe(kept);
    const shown = main(reopened);
    expect(shown).toContain("Words from tab two");
    expect(shown).not.toContain("Words from tab one");
    expect(shown).not.toContain("Stale words");
    expect(await listOf(colleague, "/requests", "My Requests")).not.toContain("Leave request");
  });
});

describe("the server log", () => {
  it("holds no answer, note or reason posted here, in its own or a log line's escaped form", () => {
    const log = readFileSync(inject("serverLogPath"), "utf8").slice(logStart);
    // The control: the leaver's test made a refused terminate, which the action logs. Without it
    // an empty or misplaced log would pass every check below.
    expect(staleTerminateLogged, "the leaver's test ran its stale terminate").toBe(true);
    expect(log).toMatch(/"event":"hr-action","action":"terminate","outcome":"conflict"/);
    expect(posted.length).toBeGreaterThan(0);
    for (const text of posted) {
      expect(log).not.toContain(text);
      // A log line is JSON, which escapes quotes and backslashes.
      expect(log).not.toContain(JSON.stringify(text).slice(1, -1));
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
