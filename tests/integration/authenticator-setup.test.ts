import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { afterAll, describe, expect, inject, it } from "vitest";

import { secondFactorMessages } from "@/app/login/messages";
import { awaitingMessage } from "@/components/auth/enrolment-forms";
import { ensurePersonCommand, runCommand, type Terminal } from "@/lib/auth/provisioning";

import { aalOf, nextCode, type EnrolledFactor } from "./factor-trust";
import {
  admin,
  appUrl,
  Browser,
  deleteTestUsers,
  expectNoCredentialLeaks,
  publicClient,
  signIn,
  stores,
  trackUser,
  uniqueEmail,
  type HttpResult,
  type TestUser,
} from "./support";

/*
 * Setting up an authenticator, the whole path over HTTP against the built application: an HR
 * member made on the command line signs in with their password, sets up an app with their
 * one-time code on /auth/enrol, waits, and reaches the HR pages only once an operator has run
 * confirm-enrolment. Beside it, the ways in that must stay shut: a factor planted through Auth
 * with the password alone, a code replaced while the member waits, and a stale unverified factor.
 */

const serverLogPath = inject("serverLogPath");
const fixtureManager = inject("fixtureManager");
const operator = inject("fixtureHrEmail");

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

/** Every body the application sent here, apart from the start's answer, which holds the key. */
const bodies: string[] = [];
const locations: string[] = [];
const keep = (result: HttpResult) => {
  bodies.push(result.body);
  if (result.location) locations.push(result.location);
  return result;
};

/** The build's ids for the setup page's two actions. */
const actionIds = (() => {
  const manifest = JSON.parse(
    readFileSync(join(process.cwd(), ".next/server/server-reference-manifest.json"), "utf8"),
  ) as { node: Record<string, { filename?: string; exportedName?: string }> };
  const ids = new Map<string, string>();
  for (const [id, entry] of Object.entries(manifest.node)) {
    if (entry.filename === "src/app/auth/enrol/actions.ts" && entry.exportedName) {
      ids.set(entry.exportedName, id);
    }
  }
  return ids;
})();

const { encodeReply } = createRequire(import.meta.url)(
  "next/dist/compiled/react-server-dom-turbopack/client.node",
) as { encodeReply: (value: unknown) => Promise<FormData | string> };

type Answer = { kind?: string; qrImage?: string; secret?: string };

/**
 * An action's answer as React sends it: rows of `<id>:<payload>`. A string of 1,024 characters or
 * more, such as the QR, is a row of its own, `<id>:T<byte length in hex>,<text>`, with no line end
 * after it, and the object holds "$<id>" in its place. Every other row runs to the end of its line.
 */
function answerRows(body: string): { text: Map<string, string>; other: string[] } {
  const bytes = Buffer.from(body, "utf8");
  const text = new Map<string, string>();
  const other: string[] = [];
  let at = 0;
  while (at < bytes.length) {
    const colon = bytes.indexOf(":", at);
    if (colon < 0) throw new Error(`An answer row has no id: ${bytes.subarray(at, at + 40)}`);
    if (bytes[colon + 1] === "T".charCodeAt(0)) {
      const comma = bytes.indexOf(",", colon);
      const length = Number.parseInt(bytes.subarray(colon + 2, comma).toString("latin1"), 16);
      if (comma < 0 || !(length >= 0) || comma + 1 + length > bytes.length) {
        throw new Error("An answer's text row is cut short.");
      }
      text.set(
        bytes.subarray(at, colon).toString("latin1"),
        bytes.subarray(comma + 1, comma + 1 + length).toString("utf8"),
      );
      at = comma + 1 + length;
    } else {
      const end = bytes.indexOf("\n", colon);
      const stop = end < 0 ? bytes.length : end;
      other.push(bytes.subarray(colon + 1, stop).toString("utf8"));
      at = stop + 1;
    }
  }
  return { text, other };
}

/**
 * The setup action's answer, as the page's React reads it: the row holding an object with a
 * "kind", its references to text rows followed and "$$" unescaped. A redirect's answer has none.
 */
function readAnswer(body: string): Answer {
  const { text, other } = answerRows(body);
  const found = other
    .filter((payload) => payload.startsWith("{"))
    .map((payload) => JSON.parse(payload) as Record<string, unknown>)
    .find((row) => typeof row.kind === "string");
  if (!found) return {};
  const fields = Object.entries(found).map(([name, value]) => {
    if (typeof value !== "string") return [name, value];
    if (/^\$[0-9a-f]+$/.test(value)) {
      const row = text.get(value.slice(1));
      if (row === undefined) throw new Error(`The answer's ${name} names a row it doesn't hold.`);
      return [name, row];
    }
    return [name, value.startsWith("$$") ? value.slice(1) : value];
  });
  return Object.fromEntries(fields) as Answer;
}

/** Posts one of the page's forms as useActionState does, with no previous state. */
async function post(browser: Browser, action: string, code: string, keepBody = true) {
  const id = actionIds.get(action);
  if (!id) throw new Error(`The build has no ${action}.`);
  const form = new FormData();
  form.set("code", code);
  const origin = new URL(appUrl).origin;
  const result = await browser.request("/auth/enrol", {
    method: "POST",
    headers: {
      "next-action": id,
      accept: "text/x-component",
      origin,
      "sec-fetch-site": "same-origin",
    },
    body: await encodeReply([null, form]),
  });
  if (keepBody) keep(result);
  else if (result.location) locations.push(result.location);
  // A redirect from an action comes back as a header naming the target, then ";push" or ";replace".
  const redirect = (result.headers.get("x-action-redirect") ?? result.location)?.split(";")[0];
  return {
    status: result.status,
    answer: readAnswer(result.body),
    redirect: redirect ?? null,
  };
}

/** An HR member through the command line, as an operator makes one: password and code printed. */
async function newMember(label: string): Promise<TestUser & { code: string }> {
  const email = uniqueEmail(label);
  await ensurePersonCommand(stores, {
    employeeNumber: `IT-${email.slice(-20, -12).toUpperCase()}`,
    email,
    given: "Test",
    family: label,
    title: "Test fixture",
    department: "EXE",
    location: "DUB",
    manager: fixtureManager,
  });
  const printed = await runCommand(stores, ["create", email, "hr"]);
  const password = /Local password: (\S+)/.exec(printed)?.[1] ?? "";
  const code = /shown only now: ([0-9a-f]{32})/.exec(printed)?.[1] ?? "";
  const { data } = await admin.auth.admin.listUsers({ perPage: 1000 });
  const userId = data.users.find((user) => user.email === email)?.id ?? "";
  trackUser(userId, password);
  expect([password.length > 0, code.length, userId.length > 0]).toEqual([true, 32, true]);
  return { userId, email, password, code };
}

/** The operator's terminal: retypes the email and answers yes, and keeps what it was shown. */
function terminalFor(email: string, shown: string[]): Terminal {
  const answers = [email, "yes"];
  return { show: (text) => shown.push(text), ask: async () => answers.shift() ?? "" };
}

async function confirm(member: TestUser, shown: string[] = []) {
  return runCommand({ ...stores, terminal: terminalFor(member.email, shown) }, [
    "confirm-enrolment",
    member.email,
    "--operator",
    operator,
  ]);
}

const hrAccess = async (browser: Browser) => keep(await browser.get("/api/admin/access")).status;

/**
 * The server log's lines naming a setup step that failed, to say which step broke when a start or
 * verify isn't what was expected. They hold the step and an error name, never a code or key.
 */
const setupFailures = () =>
  readFileSync(serverLogPath, "utf8")
    .split("\n")
    .filter((line) => /^Authenticator setup .+ failed: /.test(line))
    .join("\n") || "no setup step logged a failure";

/** Signs in with the password, lands on the setup page, and sets up an app with the code. */
async function setUp(member: TestUser & { code: string }) {
  const browser = new Browser();
  expect(keep(await signIn(browser, member)).location).toBe("/auth/enrol");
  const page = keep(await browser.get("/auth/enrol"));
  expect(page.status).toBe(200);
  expect(page.headers.get("content-security-policy")).toMatch(/img-src 'self' data:/);
  expect(page.headers.get("cache-control")).toContain("no-store");

  // Typed as people copy codes: in capitals, with spaces.
  const typed = ` ${member.code.toUpperCase().replace(/(.{8})/g, "$1 ")}`;
  const started = await post(browser, "startEnrolmentAction", typed, false);
  expect(started.answer.kind, setupFailures()).toBe("started");
  expect(started.answer.qrImage).toMatch(/^data:image\/svg\+xml;base64,/);
  const factors = (await admin.auth.admin.mfa.listFactors({ userId: member.userId })).data;
  const unverified = factors?.factors.filter((factor) => factor.status === "unverified") ?? [];
  expect(unverified).toHaveLength(1);
  const factor: EnrolledFactor = {
    factorId: unverified[0].id,
    secret: started.answer.secret ?? "",
    lastStep: 0,
  };

  const verified = await post(browser, "verifyEnrolmentAction", await nextCode(factor));
  expect(verified.answer.kind, setupFailures()).toBe("verified");
  expect(aalOf(browser.readSession() as never)).toBe("aal2");
  qrs.push(started.answer.qrImage ?? "");
  return { browser, factor, qrImage: started.answer.qrImage ?? "" };
}

const waiting = (html: string) => html.replaceAll("&#x27;", "'").includes(awaitingMessage);

/** The QRs the start answers held, in order: each test's own, to show the samples are its own. */
const qrs: string[] = [];

/**
 * What would give a QR away if it leaked: its whole data URL, and a long run from the middle of
 * its base64 and of the decoded SVG, as a log might hold it undecoded. A run spans dozens of
 * modules, so it is this QR's alone; a short piece could be one module's markup, which every QR
 * shares, as are its opening and closing.
 */
function qrSamples(qrImage: string): string[] {
  const base64 = qrImage.slice("data:image/svg+xml;base64,".length);
  const svg = Buffer.from(base64, "base64").toString("utf8");
  const middle = (text: string) => {
    const length = Math.min(4_000, Math.floor(text.length / 2));
    const start = Math.floor((text.length - length) / 2);
    return text.slice(start, start + length);
  };
  return [qrImage, middle(base64), middle(svg)];
}

/** /access-denied, loaded, with the refusal it shows for a member whose factor isn't trusted. */
async function refusalPage(browser: Browser) {
  const page = keep(await browser.get("/access-denied"));
  expect(page.status).toBe(200);
  expect(page.body).toContain(secondFactorMessages["reset-needed"]);
  return page.body;
}

describe("setting up an authenticator with a one-time code", () => {
  it("waits for an operator, then reaches the HR pages, and the key, QR and code never leak", async () => {
    const member = await newMember("enrol");
    const { browser, factor, qrImage } = await setUp(member);

    // Set up, not yet confirmed: the page says so, and the HR pages stay shut.
    expect(waiting(keep(await browser.get("/auth/enrol")).body)).toBe(true);
    expect(await hrAccess(browser)).toBe(403);
    // Waiting, the member is sent away from the setup actions (the data tests cover a used code).
    const again = await post(browser, "startEnrolmentAction", member.code);
    expect(again.redirect).toBe("/access-denied");
    expect(again.answer.kind).toBeUndefined();

    const shown: string[] = [];
    const confirmed = await confirm(member, shown);
    expect(confirmed).toContain(`Confirmed authenticator ${factor.factorId}`);
    expect(confirmed).toContain("they can reload the page or sign in again");
    expect(shown.join("\n")).toContain("Set up through the app with a one-time code: yes");
    expect(await hrAccess(browser)).toBe(200);

    // The key, the QR and the code were in the start's answer alone: no other page, no address,
    // no server log line and nothing the operator saw holds any of them.
    const log = readFileSync(serverLogPath, "utf8");
    const secrets = [member.code, factor.secret, ...qrSamples(qrImage), "otpauth://"];
    for (const text of [...bodies, ...locations, log, confirmed, ...shown]) {
      for (const secret of secrets) expect(text).not.toContain(secret);
    }
  });

  it("removes a stale unverified factor when the member starts again", async () => {
    const member = await newMember("stale");
    // An earlier attempt left an unverified factor, enrolled at aal1 with the password alone.
    const client = publicClient();
    await client.auth.signInWithPassword({ email: member.email, password: member.password });
    const stale = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: "earlier" });
    expect(stale.error).toBeNull();

    const { factor } = await setUp(member);
    const ids = (await admin.auth.admin.mfa.listFactors({ userId: member.userId })).data?.factors;
    expect(ids?.map((one) => one.id)).toEqual([factor.factorId]);
    // The leak check's QR samples belong to one QR: none of the first test's is in this one.
    expect(qrs).toHaveLength(2);
    for (const sample of qrSamples(qrs[0])) expect(qrs[1]).not.toContain(sample);
    expect(Buffer.from(qrs[1].split(",")[1], "base64").toString()).not.toContain(
      qrSamples(qrs[0])[2],
    );
  });

  it("refuses wrong codes alike, and stops counting them at the limit", async () => {
    const member = await newMember("limit");
    const browser = new Browser();
    keep(await signIn(browser, member));
    for (const wrong of ["0".repeat(32), "not a code", member.code.slice(1), ""]) {
      expect((await post(browser, "startEnrolmentAction", wrong)).answer.kind).toBe("refused");
    }
    expect((await post(browser, "startEnrolmentAction", "f".repeat(32))).answer.kind).toBe(
      "refused",
    );
    // Five refusals: even the right code now waits.
    expect((await post(browser, "startEnrolmentAction", member.code)).answer.kind).toBe("limited");
  });
});

describe("what confirm-enrolment refuses", () => {
  it("refuses a factor planted through Auth with the password alone, which never reaches HR", async () => {
    const member = await newMember("planted");
    const client = publicClient();
    await client.auth.signInWithPassword({ email: member.email, password: member.password });
    const planted = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: "planted" });
    const factor: EnrolledFactor = {
      factorId: planted.data?.id ?? "",
      secret: planted.data?.totp.secret ?? "",
      lastStep: 0,
    };
    const raised = await client.auth.mfa.challengeAndVerify({
      factorId: factor.factorId,
      code: await nextCode(factor),
    });
    expect(raised.error).toBeNull();
    const session = (await client.auth.getSession()).data.session;
    const browser = new Browser();
    browser.writeSession(session as unknown as Record<string, unknown>);

    expect(await hrAccess(browser)).toBe(403);
    // The page never says "waiting" for it: no setup with a code names it.
    expect(waiting(await refusalPage(browser))).toBe(false);
    await expect(confirm(member)).rejects.toThrow(/Not confirmed: .*no setup with a one-time code/);
    expect(await hrAccess(browser)).toBe(403);
  });

  it("refuses a setup whose code was replaced while the member waited", async () => {
    const member = await newMember("replaced");
    const { browser } = await setUp(member);
    await runCommand(stores, ["enrolment-grant", member.email, "--operator", operator]);

    // The page no longer says "waiting": the command would refuse, and it does.
    expect(waiting(await refusalPage(browser))).toBe(false);
    await expect(confirm(member)).rejects.toThrow(/Not confirmed: .*not the newest/);
    expect(await hrAccess(browser)).toBe(403);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
