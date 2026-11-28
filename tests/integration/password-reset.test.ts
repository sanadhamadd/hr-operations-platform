import { randomUUID } from "node:crypto";

import { afterAll, describe, expect, it } from "vitest";

import { disableMember } from "@/lib/auth/provisioning";

import {
  admin,
  appUrl,
  Browser,
  createTestUser,
  deleteTestUsers,
  expectNoCredentialLeaks,
  latestEmailHtml,
  mailpitUrl,
  signedInBrowser,
  signIn,
  trackUser,
  type HttpResult,
  type TestUser,
} from "./support";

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
  expect(saved.location).toBe("/login?notice=password-reset");
  return password;
}

describe("requesting a password reset", () => {
  it("links to the reset form from the sign-in page", async () => {
    expect((await new Browser().get("/login")).body).toContain('href="/auth/forgot-password"');
    expect((await new Browser().get("/auth/forgot-password")).status).toBe(200);
  });

  it("serves the reset pages with this request's script nonce on every script", async () => {
    const user = await createTestUser("employee", "reset-nonce");
    const recovering = new Browser();
    await recovering.get(await generatedResetLink(user.email));

    for (const response of [
      await new Browser().get("/auth/forgot-password"),
      await new Browser().get("/auth/forgot-password?sent=1"),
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
    await disableMember(admin, disabled.userId);
    const unknown = `it.reset-unknown.${randomUUID().slice(0, 8)}@example.com`;

    const results = [];
    for (const email of [known.email, disabled.email, unknown, "not an email address"]) {
      results.push(await requestReset(email, uniqueClient()));
    }

    for (const { response, elapsedMs } of results) {
      expect(visible(response)).toEqual(sentResponse);
      expect(elapsedMs).toBeGreaterThanOrEqual(minimumResponseMs);
    }
    expect(await emailCount(unknown)).toBe(0);
    await resetLinkFor(known.email);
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
});

describe("completing a password reset", () => {
  it("lets the user choose a new password from the emailed link, then sign in with it", async () => {
    const user = await createTestUser("employee", "reset-happy");
    await requestReset(user.email, uniqueClient());
    const link = await resetLinkFor(user.email);

    const browser = new Browser();
    const confirmed = await browser.get(link);
    expect(confirmed.status).toBe(303);
    expect(confirmed.location).toBe("/auth/set-password");

    const form = await browser.get("/auth/set-password");
    expect(form.status).toBe(200);
    expect(form.body).toContain(user.email);

    const password = await choosePassword(browser, user);
    expect(browser.hasSession()).toBe(false);
    expect((await new Browser().get("/login?notice=password-reset")).body).toContain(
      "every session has been signed out",
    );

    expect((await signIn(new Browser(), user)).location).toBe("/login?error=invalid");
    expect((await signIn(new Browser(), { ...user, password })).location).toBe("/chat");

    // The link works only once.
    const reused = await new Browser().get(link);
    expect(reused.location).toBe("/login?error=link");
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
      const response = await new Browser().get(`${link}&${name}=${encodeURIComponent(target)}`);
      expect(response.status).toBe(303);
      expect(response.location).toBe("/auth/set-password");
    }
  });

  it("rejects an invalid reset link", async () => {
    const browser = new Browser();
    const response = await browser.get("/auth/confirm?token_hash=invalid&type=recovery");
    expect(response.location).toBe("/login?error=link");
    expect(browser.hasSession()).toBe(false);
  });

  it("gives a banned account no usable session from a reset link", async () => {
    const user = await createTestUser("employee", "reset-banned");
    const link = await generatedResetLink(user.email);
    await disableMember(admin, user.userId);

    const browser = new Browser();
    const response = await browser.get(link);
    expect(response.location).toBe("/login?error=link");
    expect((await browser.get("/auth/set-password")).location).toBe("/login");
    expect((await browser.get("/chat")).status).not.toBe(200);
  });

  it("ends every session of the account, so an old HR session is refused", async () => {
    const hr = await createTestUser("hr_admin", "reset-hr");
    const elsewhere = await signedInBrowser(hr);
    expect((await elsewhere.get("/api/admin/access")).status).toBe(200);

    const resetting = new Browser();
    await resetting.get(await generatedResetLink(hr.email));
    const password = await choosePassword(resetting, hr);

    // The other browser still holds its old access token, which is no longer accepted.
    expect((await elsewhere.get("/api/admin/access")).status).toBe(401);
    expect((await elsewhere.get("/admin/inbox")).location).toMatch(/^\/login/);

    expect((await signIn(new Browser(), { ...hr, password })).location).toBe("/admin/inbox");
  });
});
