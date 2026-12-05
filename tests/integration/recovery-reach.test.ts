import { afterAll, describe, expect, it } from "vitest";

import { resetAuthenticator } from "@/lib/auth/provisioning";

import { nextCode } from "./factor-trust";
import {
  admin,
  Browser,
  createTestUser,
  deleteTestUsers,
  enrolledFactorOf,
  expectNoCredentialLeaks,
  stores,
  trustFactors,
  type TestUser,
} from "./support";

/*
 * A password reset link makes an aal1 session from an email link. Whatever an HR member's
 * second-factor state, that session reaches no HR page and no HR API; only the challenge, from
 * the same session, lets a member with a trusted factor in.
 */

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

const hrPages = ["/admin/inbox", "/admin/people"];
const freshChallenge = "/auth/two-factor?reason=fresh&returnTo=%2Fauth%2Fset-password";

/** A browser holding the session a reset link opens, as the reset page's button does. */
async function recoverySession(user: TestUser) {
  const { data, error } = await admin.auth.admin.generateLink({
    type: "recovery",
    email: user.email,
  });
  expect(error).toBeNull();
  const browser = new Browser();
  const confirm = await browser.postForm("/auth/confirm", {
    token_hash: data.properties!.hashed_token,
  });
  expect(confirm.status).toBe(303);
  expect(browser.hasSession()).toBe(true);
  return { browser, landing: confirm.location };
}

/** Every HR page sends the session to `to`, and the HR API refuses it as second-factor. */
async function expectNoHrReach(browser: Browser, to: string | ((path: string) => string)) {
  for (const path of hrPages) {
    const page = await browser.get(path);
    expect(page.status, path).toBe(307);
    expect(page.location, path).toBe(typeof to === "function" ? to(path) : to);
  }
  const api = await browser.get("/api/admin/access");
  expect(api.status).toBe(403);
  expect(JSON.parse(api.body)).toEqual({ error: "second-factor" });
}

describe("a reset link's session reaches no HR data", () => {
  it("c1: an HR member who never enrolled, sent to set the first password", async () => {
    const member = await createTestUser("hr", "reach-c1", { secondFactor: false });
    const { browser, landing } = await recoverySession(member);
    expect(landing).toBe("/auth/set-password");
    await expectNoHrReach(browser, "/access-denied");
  });

  it("c2: an HR member after an authenticator reset", { timeout: 60_000 }, async () => {
    const member = await createTestUser("hr", "reach-c2");
    const operator = await createTestUser("hr", "reach-operator");
    await resetAuthenticator(stores, member.email, operator.email);
    // Past the reset's five-second margin, as a link opened minutes later would be; a session
    // from within it is refused for that reason instead.
    await new Promise((resolve) => setTimeout(resolve, 7_000));
    const { browser, landing } = await recoverySession(member);
    expect(landing).toBe("/access-denied");
    await expectNoHrReach(browser, "/access-denied");
  });

  it("e: an HR member whose factor is no longer trusted", async () => {
    const member = await createTestUser("hr", "reach-e");
    await trustFactors(member, []);
    const { browser, landing } = await recoverySession(member);
    expect(landing).toBe("/access-denied");
    await expectNoHrReach(browser, "/access-denied");
  });

  it("d: an HR member with a trusted factor, until the challenge from the same session", async () => {
    const member = await createTestUser("hr", "reach-d");
    const { browser, landing } = await recoverySession(member);
    expect(landing).toBe(freshChallenge);
    // The challenge names each page to come back to after the code.
    await expectNoHrReach(
      browser,
      (path) => `/auth/two-factor?${new URLSearchParams({ returnTo: path })}`,
    );

    // Positive control: the same recovery session, after the code, reaches the HR pages and API.
    const verified = await browser.postForm("/auth/two-factor/verify", {
      code: await nextCode(enrolledFactorOf(member)),
      returnTo: "/admin/inbox",
    });
    expect(verified.status).toBe(303);
    expect(verified.location).toBe("/admin/inbox");
    for (const path of [...hrPages, "/api/admin/access"]) {
      expect((await browser.get(path)).status, path).toBe(200);
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
