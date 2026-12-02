import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { aalOf, nextCode, wrongCode } from "./factor-trust";
import {
  Browser,
  createTestUser,
  deleteTestUsers,
  enrolledFactorOf,
  expectNoCredentialLeaks,
  factorIdsOf,
  publicClient,
  sessionBrowserFor,
  signIn,
  trustFactors,
  type TestUser,
} from "./support";

/*
 * The second-factor challenge on the real path: a password sign-in through the login form, the
 * challenge page, a real TOTP code to the verify route, and the aal2 session it leaves in the
 * cookies (T10a2).
 */

let hr: TestUser;

beforeAll(async () => {
  hr = await createTestUser("hr", "challenge");
});

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

/** Signs `user` in with the password and checks it lands on the challenge. */
async function signedInAtAal1(user: TestUser, next?: string): Promise<Browser> {
  const browser = new Browser();
  const login = await signIn(browser, user, next);
  expect(login.status).toBe(303);
  expect(login.location).toBe(
    next ? `/auth/two-factor?${new URLSearchParams({ returnTo: next })}` : "/auth/two-factor",
  );
  expect(aalOf(browser.readSession() as never)).toBe("aal1");
  return browser;
}

describe("the challenge", () => {
  it("takes an HR member from a password sign-in to the HR console at aal2", async () => {
    const browser = await signedInAtAal1(hr);
    const page = await browser.get("/auth/two-factor");
    expect(page.status).toBe(200);
    expect(page.body).toMatch(/<input[^>]*name="code"/);
    expect((await browser.get("/admin/inbox")).location).toBe("/auth/two-factor");

    const verified = await browser.postForm("/auth/two-factor/verify", {
      code: await nextCode(enrolledFactorOf(hr)),
      returnTo: "/admin/inbox",
    });
    expect(verified.status).toBe(303);
    expect(verified.location).toBe("/admin/inbox");
    expect(aalOf(browser.readSession() as never)).toBe("aal2");
    expect((await browser.get("/admin/inbox")).status).toBe(200);
    expect((await browser.get("/api/admin/access")).status).toBe(200);
    // At aal2 the page has nothing left to ask and sends the member on.
    expect((await browser.get("/auth/two-factor")).location).toBe("/admin/inbox");
  });

  it("returns to the page asked for at sign-in, and never to another site", async () => {
    const browser = await signedInAtAal1(hr, "/admin/people");
    const page = await browser.get("/auth/two-factor?returnTo=%2Fadmin%2Fpeople");
    expect(page.body).toContain('name="returnTo" value="/admin/people"');

    // The posted value is checked again: an outside target falls back to home.
    const verified = await browser.postForm("/auth/two-factor/verify", {
      code: await nextCode(enrolledFactorOf(hr)),
      returnTo: "//evil.example/admin",
    });
    expect(verified.location).toBe("/admin/inbox");
  });

  it("keeps a refreshed token while the factor is trusted, and refuses it after a reset", async () => {
    const browser = await signedInAtAal1(hr);
    await browser.postForm("/auth/two-factor/verify", {
      code: await nextCode(enrolledFactorOf(hr)),
      returnTo: "/admin/inbox",
    });
    const session = browser.readSession();
    const client = publicClient();
    await client.auth.setSession({
      access_token: String(session.access_token),
      refresh_token: String(session.refresh_token),
    });
    const { data, error } = await client.auth.refreshSession();
    expect(error).toBeNull();
    const refreshed = sessionBrowserFor({ user: hr, client, session: data.session! });
    expect(aalOf(data.session!)).toBe("aal2");
    expect((await refreshed.get("/api/admin/access")).status).toBe(200);

    // A reset later than the refreshed token's issue time: the token no longer counts.
    await trustFactors(hr, factorIdsOf(hr.userId), { resetAt: new Date(Date.now() + 60_000) });
    const refused = await refreshed.get("/api/admin/access");
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body)).toEqual({ error: "second-factor" });
  });
});

describe("a wrong code", () => {
  let member: TestUser;
  let browser: Browser;

  beforeAll(async () => {
    member = await createTestUser("hr", "challenge-wrong");
    browser = await signedInAtAal1(member);
  });

  it("gets one message, and nothing sent back carries the code (B's T10a2 note 5)", async () => {
    const code = wrongCode(enrolledFactorOf(member));
    const answer = await browser.postForm("/auth/two-factor/verify", {
      code,
      returnTo: "/admin/inbox",
    });
    expect(answer.status).toBe(303);
    expect(answer.location).toBe("/auth/two-factor?returnTo=%2Fadmin%2Finbox&error=code");
    expect(answer.body).not.toContain(code);
    const page = await browser.get(answer.location!);
    expect(page.body).toContain("That code did not work.");
    expect(page.body).not.toContain(code);
    expect(aalOf(browser.readSession() as never)).toBe("aal1");
  });

  it("stops the page after five, refusing even the correct code (the page counter)", async () => {
    // One failure so far, from the test above.
    for (let n = 0; n < 4; n += 1) {
      const answer = await browser.postForm("/auth/two-factor/verify", {
        code: wrongCode(enrolledFactorOf(member)),
      });
      expect(answer.location).toContain("error=code");
    }
    const correct = await browser.postForm("/auth/two-factor/verify", {
      code: await nextCode(enrolledFactorOf(member)),
    });
    expect(correct.location).toContain("error=limited");
    expect(aalOf(browser.readSession() as never)).toBe("aal1");
    expect((await browser.get(correct.location!)).body).toContain("Too many codes did not work.");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
