import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resetAuthenticator } from "@/lib/auth/provisioning";
import { freshChallengePath, passwordFreshSeconds } from "@/lib/auth/two-factor";

import { enrolTotp, nextCode, type EnrolledFactor } from "./factor-trust";
import {
  admin,
  Browser,
  createTestUser,
  deleteTestUsers,
  enrolledFactorOf,
  expectNoCredentialLeaks,
  inviteTestUser,
  latestEmailHtml,
  publicClient,
  sessionBrowserFor,
  signIn,
  signInOnce,
  stores,
  trackUser,
  trustFactors,
  uniqueEmail,
  type HttpResult,
  type TestUser,
} from "./support";

/*
 * Who may change their password, cell by cell of the route table (passwordChangeGate), on the
 * real Auth server: the cells that differ from "allowed at aal1".
 */

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

const setPassword = "/auth/set-password";
const reauthenticate = `${setPassword}?error=reauthenticate`;
const changed = "/login?notice=password-changed";

/** A recovery link created directly by the Auth server, as the email would carry. */
async function resetLink(email: string): Promise<string> {
  const { data, error } = await admin.auth.admin.generateLink({ type: "recovery", email });
  expect(error).toBeNull();
  return data.properties!.hashed_token;
}

/**
 * Waits until a new session is issued past the reset's margin (five seconds after resetAt), as one
 * opened minutes after the reset is: a session from within it counts as one from before the reset
 * and is refused as such, whatever the cell.
 */
function pastResetMargin(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 7_000));
}

/** Opens a reset link as the reset page's button does: a same-origin POST of the token. */
function openResetLink(browser: Browser, tokenHash: string): Promise<HttpResult> {
  return browser.postForm("/auth/confirm", { token_hash: tokenHash });
}

/** Posts a new password, tracked so the leak check can look for it. */
function postPassword(
  browser: Browser,
  user: TestUser,
): Promise<HttpResult> & { password: string } {
  const password = `Changed-${randomUUID()}`;
  trackUser(user.userId, password);
  const posted = browser.postForm("/auth/update-password", { password, confirmPassword: password });
  return Object.assign(posted, { password });
}

/** Whether `password` signs the account in: the old one after a refusal, the new one after a change. */
async function signsIn(user: TestUser, password: string): Promise<boolean> {
  return (await signIn(new Browser(), { ...user, password })).location !== "/login?error=invalid";
}

/** The fresh challenge, answered from `browser`, back to the password form. */
async function passFreshChallenge(browser: Browser, factor: EnrolledFactor) {
  const page = await browser.get(freshChallengePath(setPassword));
  expect(page.status).toBe(200);
  expect(page.body).toContain(`name="returnTo" value="${setPassword}"`);
  expect(page.body).toContain('name="reason" value="fresh"');
  const verified = await browser.postForm("/auth/two-factor/verify", {
    code: await nextCode(factor),
    returnTo: setPassword,
    reason: "fresh",
  });
  // Straight back to the form, which now lets the member in: no loop.
  expect(verified.location).toBe(setPassword);
  expect((await browser.get(setPassword)).status).toBe(200);
}

describe("members who hold an authenticator", () => {
  // b: an employee with an authenticator of their own; d: an HR member with a trusted one. Both
  // sessions start now, at aal2, and age while the other cells run.
  let employee: TestUser;
  let employeeFactor: EnrolledFactor;
  let employeeBrowser: Browser;
  let hr: TestUser;
  let hrBrowser: Browser;
  let startedAt: number;

  beforeAll(async () => {
    employee = await createTestUser("employee", "pw-voluntary");
    const client = publicClient();
    const { error } = await client.auth.signInWithPassword({
      email: employee.email,
      password: employee.password,
    });
    expect(error).toBeNull();
    const enrolled = await enrolTotp(client);
    trackUser(employee.userId, enrolled.factor.secret);
    employeeFactor = enrolled.factor;
    employeeBrowser = sessionBrowserFor({ user: employee, client, session: enrolled.session });

    hr = await createTestUser("hr", "pw-trusted");
    hrBrowser = sessionBrowserFor(await signInOnce(hr));
    startedAt = Date.now();
  });

  it("are let in to the form while their code is fresh", async () => {
    expect((await employeeBrowser.get(setPassword)).status).toBe(200);
    expect((await hrBrowser.get(setPassword)).status).toBe(200);
  });

  describe("cells without an authenticator", () => {
    it("c1: an invited HR member sets the first password at aal1", async () => {
      const email = uniqueEmail("pw-invited-hr");
      const userId = await inviteTestUser(email, "hr");
      const link = /href="([^"]+)"/
        .exec(await latestEmailHtml(email))?.[1]
        .replaceAll("&amp;", "&");
      const browser = new Browser();
      expect((await browser.get(`/auth/confirm${new URL(link!).search}`)).location).toBe(
        setPassword,
      );
      expect((await browser.get(setPassword)).status).toBe(200);
      const posted = postPassword(browser, { userId, email, password: "" });
      expect((await posted).location).toBe(changed);
    });

    it(
      "c2: after a reset, refused with the old password and with a reset link",
      { timeout: 60_000 },
      async () => {
        const member = await createTestUser("hr", "pw-reset");
        const operator = await createTestUser("hr", "pw-operator");
        await resetAuthenticator(stores, member.email, operator.email);
        await pastResetMargin();

        const signedIn = new Browser();
        await signIn(signedIn, member);
        expect(signedIn.hasSession()).toBe(true);
        expect((await signedIn.get(setPassword)).location).toBe("/access-denied");
        const refused = postPassword(signedIn, member);
        expect((await refused).location).toBe("/access-denied");

        const recovering = new Browser();
        expect((await openResetLink(recovering, await resetLink(member.email))).location).toBe(
          "/access-denied",
        );
        expect((await recovering.get(setPassword)).location).toBe("/access-denied");
        const alsoRefused = postPassword(recovering, member);
        expect((await alsoRefused).location).toBe("/access-denied");

        expect(await signsIn(member, member.password)).toBe(true);
        expect(await signsIn(member, refused.password)).toBe(false);
        expect(await signsIn(member, alsoRefused.password)).toBe(false);
      },
    );

    it(
      "c2: after a reset that expired the password, once from a reset link",
      { timeout: 60_000 },
      async () => {
        const member = await createTestUser("hr", "pw-expired");
        const operator = await createTestUser("hr", "pw-expirer");
        await resetAuthenticator(stores, member.email, operator.email, { expirePassword: true });
        await pastResetMargin();

        // Without a reset link, the expiry allows nothing.
        const signedIn = new Browser();
        await signIn(signedIn, member);
        expect((await signedIn.get(setPassword)).location).toBe("/access-denied");

        const recovering = new Browser();
        expect((await openResetLink(recovering, await resetLink(member.email))).location).toBe(
          setPassword,
        );
        expect((await recovering.get(setPassword)).status).toBe(200);

        // Two submits racing on the same session: exactly one changes the password.
        const first = postPassword(recovering, member);
        const second = postPassword(recovering, member);
        const outcomes = [(await first).location, (await second).location];
        expect(outcomes.filter((location) => location === changed)).toHaveLength(1);
        const winner = outcomes[0] === changed ? first.password : second.password;
        const loser = outcomes[0] === changed ? second.password : first.password;
        expect(["/access-denied", "/login"]).toContain(outcomes.find((l) => l !== changed));
        expect(await signsIn(member, winner)).toBe(true);
        expect(await signsIn(member, loser)).toBe(false);

        // Used up: another reset link is refused.
        const again = new Browser();
        expect((await openResetLink(again, await resetLink(member.email))).location).toBe(
          "/access-denied",
        );
      },
    );

    it("e: an HR member whose factor is no longer trusted is refused everywhere", async () => {
      const member = await createTestUser("hr", "pw-untrusted");
      const browser = sessionBrowserFor(await signInOnce(member));
      await trustFactors(member, []);
      expect((await browser.get(setPassword)).location).toBe("/access-denied");
      const refused = postPassword(browser, member);
      expect((await refused).location).toBe("/access-denied");
      const recovering = new Browser();
      expect((await openResetLink(recovering, await resetLink(member.email))).location).toBe(
        "/access-denied",
      );
      expect(await signsIn(member, refused.password)).toBe(false);
    });
  });

  it(
    "b and d: once the code is older than five minutes, a new one is needed, then the change goes through",
    { timeout: (passwordFreshSeconds + 120) * 1000 },
    async () => {
      // A really aged session: the newest code in its amr is past the limit.
      const waitMs = startedAt + (passwordFreshSeconds + 5) * 1000 - Date.now();
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

      for (const [user, browser, factor] of [
        [employee, employeeBrowser, employeeFactor],
        [hr, hrBrowser, enrolledFactorOf(hr)],
      ] as const) {
        const refused = postPassword(browser, user);
        expect((await refused).location).toBe(reauthenticate);
        expect(await signsIn(user, refused.password)).toBe(false);
        expect((await browser.get(setPassword)).location).toBe(freshChallengePath(setPassword));

        await passFreshChallenge(browser, factor);
        const saved = postPassword(browser, user);
        expect((await saved).location).toBe(changed);
      }
    },
  );
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
