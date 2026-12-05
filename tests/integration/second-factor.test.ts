import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { secondFactorMessages } from "@/app/login/messages";

import { aalOf } from "./factor-trust";
import {
  Browser,
  createTestUser,
  deleteTestUsers,
  expectNoCredentialLeaks,
  factorIdsOf,
  sessionBrowserFor,
  signIn,
  signInOnce,
  trustFactors,
  type HttpResult,
  type TestUser,
} from "./support";

/*
 * The two-factor rule for HR members (T10a1c), on the real cookie path: every session here is a
 * real Auth session, either the one the login form leaves or one that passed the challenge, read
 * by the application's own verifySession (Hunter T10a1b L1). None is built by hand.
 */

const portalPages = ["/chat", "/forms", "/requests"];
const adminPages = [
  "/admin",
  "/admin/inbox",
  "/admin/people",
  "/admin/questions",
  "/admin/analytics",
];
const apis = ["/api/session", "/api/admin/access"];
/** Pages any session may open, signed in or not. */
const openPages = ["/", "/login", "/auth/forgot-password"];

/** React escapes quotes; the messages are compared as rendered. */
const rendered = (text: string) => text.replace(/'/g, "&#x27;").replace(/"/g, "&quot;");

/** Follows a page's redirects, at most `limit` of them, returning every location on the way. */
async function redirectChain(browser: Browser, path: string, limit = 5) {
  const visited = [path];
  let response: HttpResult = await browser.get(path);
  while (response.location && visited.length <= limit) {
    visited.push(response.location);
    response = await browser.get(response.location);
  }
  return { visited, final: response };
}

async function expectSecondFactorRefusal(
  browser: Browser,
  state: keyof typeof secondFactorMessages,
) {
  for (const path of apis) {
    const response = await browser.get(path);
    expect(response.status, path).toBe(403);
    expect(JSON.parse(response.body), path).toEqual({ error: "second-factor" });
  }
  const denied = await browser.get("/access-denied");
  expect(denied.status).toBe(200);
  expect(denied.body).toContain(rendered(secondFactorMessages[state]));
}

let hr: TestUser;
/** The browser the login form left for `hr`: its aal1 session, kept by the login route. */
let formBrowser: Browser;
/** `hr` after the challenge: the aal2 session its enrolment ended with. */
let challengedBrowser: Browser;

beforeAll(async () => {
  hr = await createTestUser("hr", "two-factor");
  formBrowser = new Browser();
  const login = await signIn(formBrowser, hr);
  expect(login.status).toBe(303);
  expect(login.location).toBe("/auth/two-factor");
  expect(formBrowser.hasSession()).toBe(true);
  expect(aalOf(formBrowser.readSession() as never)).toBe("aal1");
  // Set here, not in a test, so no test depends on another having run (Hunter T10a1c L3).
  challengedBrowser = sessionBrowserFor(await signInOnce(hr));
});

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

describe("an HR member signed in with a password only (aal1)", () => {
  it("is refused, and told on /access-denied that the authenticator code is needed", async () => {
    await expectSecondFactorRefusal(formBrowser, "challenge");
  });

  // B's T10a1c note 4: one loop over the routes the kept session can and cannot reach.
  it.each([...portalPages, ...adminPages])(
    "is sent from %s to the challenge, which returns there, with no redirect loop",
    async (path) => {
      const { visited, final } = await redirectChain(formBrowser, path);
      expect(visited).toEqual([
        path,
        `/auth/two-factor?${new URLSearchParams({ returnTo: path })}`,
      ]);
      expect(final.status).toBe(200);
    },
  );

  it("is sent from the password form to a fresh challenge that returns to the form", async () => {
    const { visited, final } = await redirectChain(formBrowser, "/auth/set-password");
    expect(visited).toEqual([
      "/auth/set-password",
      "/auth/two-factor?reason=fresh&returnTo=%2Fauth%2Fset-password",
    ]);
    expect(final.status).toBe(200);
    expect(final.body).toContain('name="returnTo" value="/auth/set-password"');
    expect(final.body).toContain('name="reason" value="fresh"');
  });

  it.each(apis)("is refused by %s with 403 second-factor", async (path) => {
    const response = await formBrowser.get(path);
    expect(response.status).toBe(403);
    expect(JSON.parse(response.body)).toEqual({ error: "second-factor" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it.each([...openPages, "/access-denied", "/auth/two-factor"])(
    "can open %s, which does not send it elsewhere",
    async (path) => {
      const response = await formBrowser.get(path);
      expect(response.status, path).toBe(200);
      expect(response.location).toBeNull();
    },
  );
});

describe("the same HR member after the challenge (aal2)", () => {
  it("is allowed into the HR console, the portal and both APIs", async () => {
    const browser = challengedBrowser;
    expect(aalOf(browser.readSession() as never)).toBe("aal2");
    for (const path of [...portalPages, "/admin/inbox", "/admin/people"]) {
      expect((await browser.get(path)).status, path).toBe(200);
    }
    for (const path of apis) expect((await browser.get(path)).status, path).toBe(200);
  });
});

describe("a change to the trust registry", () => {
  it("refuses an aal2 session as reset-needed once its factor is no longer trusted", async () => {
    const user = await createTestUser("hr", "two-factor-dropped");
    const browser = sessionBrowserFor(await signInOnce(user));
    expect((await browser.get("/api/admin/access")).status).toBe(200);

    await trustFactors(user, []);
    // The same session, with no new sign-in.
    await expectSecondFactorRefusal(browser, "reset-needed");

    // Hunter T10a1b L2: the login form for this state, too.
    const again = new Browser();
    const login = await signIn(again, user);
    expect(login.location).toBe("/access-denied");
    expect(again.hasSession()).toBe(true);
    await expectSecondFactorRefusal(again, "reset-needed");
  });

  it("refuses an aal2 session issued before the last authenticator reset", async () => {
    const browser = challengedBrowser;
    expect((await browser.get("/api/admin/access")).status).toBe(200);

    // A reset later than the token's issue time: the token no longer counts.
    await trustFactors(hr, factorIdsOf(hr.userId), { resetAt: new Date(Date.now() + 60_000) });
    await expectSecondFactorRefusal(browser, "reset-needed");
  });
});

describe("an HR member with no factor", () => {
  it("signs in to /access-denied, which says an authenticator app is needed", async () => {
    const user = await createTestUser("hr", "two-factor-none", { secondFactor: false });
    const browser = new Browser();
    const login = await signIn(browser, user);
    expect(login.status).toBe(303);
    expect(login.location).toBe("/access-denied");
    expect(browser.hasSession()).toBe(true);
    await expectSecondFactorRefusal(browser, "enrol");
  });
});

describe("signing out", () => {
  it("ends the kept aal1 session", async () => {
    const response = await formBrowser.postForm("/auth/logout", {});
    expect(response.status).toBe(303);
    expect(response.location).toBe("/login?signed_out=1");
    expect(formBrowser.hasSession()).toBe(false);
    expect((await formBrowser.get("/api/session")).status).toBe(401);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
