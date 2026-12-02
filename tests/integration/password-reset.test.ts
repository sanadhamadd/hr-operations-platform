import { randomUUID } from "node:crypto";

import { afterAll, describe, expect, it } from "vitest";

import {
  admin,
  disableMembershipOnly,
  appUrl,
  Browser,
  createTestUser,
  deleteTestUsers,
  enrolledFactorOf,
  disableTestUser,
  expectNoCredentialLeaks,
  latestEmailHtml,
  inviteTestUser,
  mailpitUrl,
  signedInBrowser,
  signIn,
  trackUser,
  type HttpResult,
  type TestUser,
} from "./support";
import { nextCode } from "./factor-trust";
import { recoveryAmrMethod } from "@/lib/auth/access";

/** The access token's claims in the browser's session cookie. */
function claimsOf(browser: Browser): { aal?: string; amr: { method: string }[] } {
  const token = String(browser.readSession().access_token);
  const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
  return { aal: payload.aal, amr: payload.amr ?? [] };
}

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

const origin = new URL(appUrl).origin;
const minimumResponseMs = 1_000;

/**
 * Posts the reset form. Each test passes its own forwarded client address, so the per-client
 * limit of one test does not affect another.
 */
async function requestReset(email: string, client: string) {
  const startedAt = Date.now();
  const response = await new Browser().request("/auth/request-reset", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin,
      "sec-fetch-site": "same-origin",
      "x-forwarded-for": client,
    },
    body: new URLSearchParams({ email }),
  });
  return { response, elapsedMs: Date.now() - startedAt };
}

/** The parts of a response a visitor can compare between two addresses. */
const visible = (response: HttpResult) => ({
  status: response.status,
  location: response.location,
  body: response.body,
});

const sentResponse = { status: 303, location: "/auth/forgot-password?sent=1", body: "" };

const unknownAddress = () => `it.reset-unknown.${randomUUID().slice(0, 8)}@example.com`;

/** The middle value: for an odd count the middle sample, else the mean of the two middle ones. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const uniqueClient = () => `198.51.100.${Math.floor(Math.random() * 250) + 1}-${randomUUID()}`;

async function emailCount(address: string): Promise<number> {
  const search = await fetch(
    `${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`,
  );
  return ((await search.json()) as { messages_count: number }).messages_count;
}

/** The path and query of the reset link in the newest email to `address`. */
async function resetLinkFor(address: string): Promise<string> {
  const html = await latestEmailHtml(address);
  const link = /href="([^"]+)"/.exec(html)?.[1].replaceAll("&amp;", "&");
  expect(link).toBeDefined();
  const url = new URL(link!);
  expect(url.pathname).toBe("/auth/confirm");
  expect(url.searchParams.get("type")).toBe("recovery");
  return `${url.pathname}${url.search}`;
}

/** Subjects of every email sent to `address`, newest first. */
async function emailSubjects(address: string): Promise<string[]> {
  const search = await fetch(
    `${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`,
  );
  return ((await search.json()) as { messages: { Subject: string }[] }).messages.map(
    (message) => message.Subject,
  );
}

/**
 * Follows a reset link the way a person does: the GET lands on the reset page without using the
 * token, and the page's button POSTs it. Returns the response to that POST.
 */
async function openResetLink(browser: Browser, link: string): Promise<HttpResult> {
  const landing = await browser.get(link);
  expect(landing.status).toBe(303);
  const page = new URL(landing.location!, appUrl);
  expect(page.pathname).toBe("/auth/reset-password");
  expect([...page.searchParams.keys()]).toEqual(["token_hash"]);
  expect((await browser.get(`${page.pathname}${page.search}`)).status).toBe(200);
  return browser.postForm("/auth/confirm", { token_hash: page.searchParams.get("token_hash")! });
}

/** A recovery link created directly by the Auth server, as the email would carry. */
async function generatedResetLink(email: string): Promise<string> {
  const { data, error } = await admin.auth.admin.generateLink({ type: "recovery", email });
  expect(error).toBeNull();
  return `/auth/confirm?token_hash=${data.properties!.hashed_token}&type=recovery`;
}

async function choosePassword(browser: Browser, user: TestUser): Promise<string> {
  const password = `Reset-${randomUUID()}`;
  trackUser(user.userId, password);
  const saved = await browser.postForm("/auth/update-password", {
    password,
    confirmPassword: password,
  });
  expect(saved.status).toBe(303);
  expect(saved.location).toBe("/login?notice=password-changed");
  return password;
}

describe("requesting a password reset", () => {
  it("links to the reset form from the sign-in page", async () => {
    expect((await new Browser().get("/login")).body).toContain('href="/auth/forgot-password"');
    expect((await new Browser().get("/auth/forgot-password")).status).toBe(200);
  });

  it("serves the reset pages with this request's script nonce on every script", async () => {
    const user = await createTestUser("employee", "reset-nonce");
    const link = await generatedResetLink(user.email);
    const recovering = new Browser();
    const landing = await recovering.get(link);
    const resetPage = await recovering.get(landing.location!);
    const token = new URL(landing.location!, appUrl).searchParams.get("token_hash")!;
    await recovering.postForm("/auth/confirm", { token_hash: token });

    for (const response of [
      await new Browser().get("/auth/forgot-password"),
      await new Browser().get("/auth/forgot-password?sent=1"),
      resetPage,
      await recovering.get("/auth/set-password"),
    ]) {
      expect(response.status).toBe(200);
      const nonce = /'nonce-([^']+)'/.exec(
        response.headers.get("content-security-policy") ?? "",
      )?.[1];
      const scripts = [...response.body.matchAll(/<script\b[^>]*>/g)].map(
        ([tag]) => /\snonce="([^"]*)"/.exec(tag)?.[1] ?? null,
      );
      expect(nonce).toBeDefined();
      expect(scripts.length).toBeGreaterThan(0);
      expect(scripts).toEqual(scripts.map(() => nonce));
    }
  });

  it("refuses a reset form submitted from another site", async () => {
    const response = await new Browser().postForm(
      "/auth/request-reset",
      { email: "someone@example.com" },
      "https://attacker.example",
    );
    expect(response.status).toBe(403);
  });

  it("answers every address the same way, padded to the same minimum time", async () => {
    const known = await createTestUser("employee", "reset-known");
    const disabled = await createTestUser("employee", "reset-disabled");
    await disableTestUser(disabled);
    const unknown = unknownAddress();

    for (const email of [known.email, disabled.email, unknown, "not an email address"]) {
      const { response, elapsedMs } = await requestReset(email, uniqueClient());
      expect(visible(response)).toEqual(sentResponse);
      expect(elapsedMs).toBeGreaterThanOrEqual(minimumResponseMs);
    }
    expect(await emailCount(unknown)).toBe(0);
    await resetLinkFor(known.email);
  });

  // Timing is compared between groups, not single requests: one request slowed by a loaded
  // machine moved a single-sample spread past its bound, while a route that waited for the email
  // would slow every known sample. Each known account is asked once, since after three sends an
  // address stops sending, which would hide the very difference this looks for (T11a).
  it("takes no longer for known addresses than for unknown ones", { timeout: 60_000 }, async () => {
    const samples = 5;
    const knownUsers = [];
    for (let index = 0; index < samples; index += 1) {
      knownUsers.push(await createTestUser("employee", `reset-timing-${index}`));
    }
    const unknownEmails = Array.from({ length: samples }, unknownAddress);

    const knownTimes: number[] = [];
    const unknownTimes: number[] = [];
    // Interleaved, so a change in load during the test falls on both groups alike.
    for (let index = 0; index < samples; index += 1) {
      for (const [email, times] of [
        [knownUsers[index].email, knownTimes],
        [unknownEmails[index], unknownTimes],
      ] as const) {
        const { response, elapsedMs } = await requestReset(email, uniqueClient());
        expect(visible(response)).toEqual(sentResponse);
        expect(elapsedMs).toBeGreaterThanOrEqual(minimumResponseMs);
        times.push(elapsedMs);
      }
    }

    expect(Math.abs(median(knownTimes) - median(unknownTimes))).toBeLessThan(100);
    for (const email of unknownEmails) expect(await emailCount(email)).toBe(0);
  });

  it("asks for an address when the field is empty", async () => {
    const { response } = await requestReset("  ", uniqueClient());
    expect(response.location).toBe("/auth/forgot-password?error=missing");
  });

  it("stops sending emails to one address after three requests, with the same response", async () => {
    const user = await createTestUser("employee", "reset-limited");

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(visible((await requestReset(user.email, uniqueClient())).response)).toEqual(
        sentResponse,
      );
    }
    await latestEmailHtml(user.email);
    const before = await emailCount(user.email);

    const limited = await requestReset(user.email, uniqueClient());
    expect(visible(limited.response)).toEqual(sentResponse);
    expect(limited.elapsedMs).toBeGreaterThanOrEqual(minimumResponseMs);

    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(await emailCount(user.email)).toBe(before);
  });

  it("stops sending emails for one client after ten requests", async () => {
    const client = uniqueClient();
    const user = await createTestUser("employee", "reset-client");

    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        requestReset(`it.reset-flood-${index}.${randomUUID().slice(0, 8)}@example.com`, client),
      ),
    );
    const limited = await requestReset(user.email, client);
    expect(visible(limited.response)).toEqual(sentResponse);

    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(await emailCount(user.email)).toBe(0);
  });

  // Known gap, left to the invitation lifecycle task (T8c), which runs on the privileged path: the
  // Auth server sends a reset to an invited user who has not accepted yet, and the link activates
  // the account outside the invitation flow (its expiry and any cancellation). Telling such a user
  // apart before sending needs the secret-key lookup, which does not belong in a public route.
  // This test records today's behaviour so the fix shows up as a deliberate change.
  it("known gap: an invited user who has not accepted can still be sent a working reset", async () => {
    const email = `it.reset-invited.${randomUUID().slice(0, 8)}@example.com`;
    await inviteTestUser(email, "employee");
    await latestEmailHtml(email);

    const { response } = await requestReset(email, uniqueClient());
    expect(visible(response)).toEqual(sentResponse);

    await expect
      .poll(() => emailSubjects(email), { timeout: 15_000 })
      .toContain("Reset your password");
    const browser = new Browser();
    expect((await openResetLink(browser, await resetLinkFor(email))).location).toBe(
      "/auth/set-password",
    );
  });
});

describe("completing a password reset", () => {
  it("lets the user choose a new password from the emailed link, then sign in with it", async () => {
    const user = await createTestUser("employee", "reset-happy");
    await requestReset(user.email, uniqueClient());
    const link = await resetLinkFor(user.email);

    const browser = new Browser();
    const confirmed = await openResetLink(browser, link);
    expect(confirmed.status).toBe(303);
    expect(confirmed.location).toBe("/auth/set-password");

    const form = await browser.get("/auth/set-password");
    expect(form.status).toBe(200);
    expect(form.body).toContain(user.email);

    const password = await choosePassword(browser, user);
    expect(browser.hasSession()).toBe(false);
    expect((await new Browser().get("/login?notice=password-changed")).body).toContain(
      "every session has been signed out",
    );

    expect((await signIn(new Browser(), user)).location).toBe("/login?error=invalid");
    expect((await signIn(new Browser(), { ...user, password })).location).toBe("/chat");

    // The owner is told that the password changed.
    await expect
      .poll(() => emailSubjects(user.email), { timeout: 15_000 })
      .toContain("Your password has been changed");

    // The token works only once.
    expect((await openResetLink(new Browser(), link)).location).toBe("/login?error=link");
  });

  it("does not use up the token when a link checker opens the link", async () => {
    const user = await createTestUser("employee", "reset-scanner");
    const link = await generatedResetLink(user.email);

    // A mail scanner opens the link, and the reset page, several times.
    const scanner = new Browser();
    for (let visit = 0; visit < 2; visit += 1) {
      const landing = await scanner.get(link);
      expect((await scanner.get(landing.location!)).status).toBe(200);
    }
    expect(scanner.hasSession()).toBe(false);

    expect((await openResetLink(new Browser(), link)).location).toBe("/auth/set-password");
  });

  it("refuses a token submitted from another site", async () => {
    const user = await createTestUser("employee", "reset-cross-site");
    const link = await generatedResetLink(user.email);
    const token = new URL(link, appUrl).searchParams.get("token_hash")!;

    const browser = new Browser();
    const response = await browser.postForm(
      "/auth/confirm",
      { token_hash: token },
      "https://attacker.example",
    );
    expect(response.status).toBe(403);
    expect(browser.hasSession()).toBe(false);
  });

  it("always continues to the password form, whatever redirect the link carries", async () => {
    const user = await createTestUser("employee", "reset-redirect");
    const targets = [
      ["next", "//attacker.example"],
      ["next", "https://attacker.example/"],
      ["next", "/admin/people"],
      ["redirect_to", "https://attacker.example/"],
    ];

    for (const [name, target] of targets) {
      // A token is single use, so each case gets a fresh link.
      const link = await generatedResetLink(user.email);
      const response = await openResetLink(
        new Browser(),
        `${link}&${name}=${encodeURIComponent(target)}`,
      );
      expect(response.status).toBe(303);
      expect(response.location).toBe("/auth/set-password");
    }
  });

  it("rejects an invalid reset link", async () => {
    const browser = new Browser();
    expect((await browser.get("/auth/confirm?token_hash=invalid&type=recovery")).location).toBe(
      "/login?error=link",
    );
    const forged = await browser.postForm("/auth/confirm", { token_hash: "ab".repeat(28) });
    expect(forged.location).toBe("/login?error=link");
    expect(browser.hasSession()).toBe(false);
  });

  it("gives a banned account no usable session from a reset link", async () => {
    const user = await createTestUser("employee", "reset-banned");
    const link = await generatedResetLink(user.email);
    await disableTestUser(user);

    const browser = new Browser();
    expect((await openResetLink(browser, link)).location).toBe("/login?error=link");
    expect((await browser.get("/auth/set-password")).location).toBe("/login");
    expect((await browser.get("/chat")).status).not.toBe(200);
  });

  it("keeps an account whose membership is disabled out of the portal after a reset link", async () => {
    const user = await createTestUser("employee", "reset-membership");
    await disableMembershipOnly(user);

    const browser = new Browser();
    expect((await openResetLink(browser, await generatedResetLink(user.email))).location).toBe(
      "/auth/set-password",
    );
    expect((await browser.get("/chat")).location).toBe("/access-denied");
    expect((await browser.get("/api/session")).status).toBe(403);
  });

  it("takes an HR member from the reset link through the challenge to a new password", async () => {
    // A reset link's session is aal1, and the Auth server refuses a password change at aal1 once
    // the account has a verified factor (the T10a1b finding), so the challenge comes first.
    const hr = await createTestUser("hr", "reset-hr");
    const elsewhere = await signedInBrowser(hr);
    expect((await elsewhere.get("/api/admin/access")).status).toBe(200);

    const resetting = new Browser();
    const opened = await openResetLink(resetting, await generatedResetLink(hr.email));
    expect(opened.location).toBe("/auth/two-factor?returnTo=%2Fauth%2Fset-password");
    // B's T10a2 note 1: the exception rests on the verified session's own amr, pinned here
    // against the method this Auth server records for a recovery link ("otp").
    expect(recoveryAmrMethod).toBe("otp");
    expect(claimsOf(resetting).amr.map((entry) => entry.method)).toEqual([recoveryAmrMethod]);
    const page = await resetting.get(opened.location!);
    expect(page.body).toContain('name="returnTo" value="/auth/set-password"');

    const verified = await resetting.postForm("/auth/two-factor/verify", {
      code: await nextCode(enrolledFactorOf(hr)),
      returnTo: "/auth/set-password",
    });
    expect(verified.status).toBe(303);
    expect(verified.location).toBe("/auth/set-password");
    expect(claimsOf(resetting).aal).toBe("aal2");
    const password = await choosePassword(resetting, hr);

    // The other browser still holds its old access token, which is no longer accepted.
    expect((await elsewhere.get("/api/admin/access")).status).toBe(401);
    expect((await elsewhere.get("/admin/inbox")).location).toMatch(/^\/login/);

    // The new password signs in, on to the challenge; the old one is refused.
    expect((await signIn(new Browser(), { ...hr, password })).location).toBe("/auth/two-factor");
    expect((await signIn(new Browser(), hr)).location).toBe("/login?error=invalid");
  });

  it("does not change an HR password from a reset link before the factor is proved", async () => {
    const hr = await createTestUser("hr", "reset-factor");
    const resetting = new Browser();
    await openResetLink(resetting, await generatedResetLink(hr.email));
    const password = `Reset-${randomUUID()}`;
    trackUser(hr.userId, password);
    const saved = await resetting.postForm("/auth/update-password", {
      password,
      confirmPassword: password,
    });
    expect(saved.status).toBe(303);
    expect(saved.location).toBe("/auth/two-factor?returnTo=%2Fauth%2Fset-password");
    // The password is unchanged: the old one still signs in, the new one does not.
    expect((await signIn(new Browser(), hr)).location).toBe("/auth/two-factor");
    expect((await signIn(new Browser(), { ...hr, password })).location).toBe(
      "/login?error=invalid",
    );
  });

  it("ends every session however much later the password is saved", async () => {
    // No reset link at all: an ordinary session changes the password, with nothing that marks it
    // as a reset and nothing that could have expired in between.
    const hr = await createTestUser("hr", "reset-later");
    const elsewhere = await signedInBrowser(hr);
    const changing = await signedInBrowser(hr);

    await choosePassword(changing, hr);

    expect((await elsewhere.get("/api/admin/access")).status).toBe(401);
    expect(changing.hasSession()).toBe(false);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
