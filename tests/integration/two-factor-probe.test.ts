import { isAuthApiError, type Session } from "@supabase/supabase-js";
import { afterAll, expect, it } from "vitest";

import { aalOf, base32Decode, totpCode } from "./factor-trust";
import {
  createTestUser,
  deleteTestUsers,
  expectNoCredentialLeaks,
  publicClient,
  sessionBrowserFor,
} from "./support";

/*
 * A permanent pinned probe: can an aal2 session outlive the factor that raised it? A password
 * holder signs in (aal1), adds and verifies a factor of their own (aal2), removes it, and keeps
 * the session, leaving only the member's trusted factor. If that session were still allowed, the
 * rule would be reading an aal2 claim that no trusted factor raised.
 *
 * Every step the Auth server refuses closes the path. The probe records which step closed it and
 * pins that step, so a pass says where the path closed, and a change in Auth that moves it fails
 * here and is looked at. If the session survives and is allowed, the test fails outright.
 */

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

const currentStep = () => Math.floor(Date.now() / 30_000);

type Step = "enrol" | "verify" | "unenrol" | "session";

/**
 * Where Auth closes the path today: an aal1 session of an account with a verified factor may not
 * enrol another one (insufficient_aal).
 */
const closingStep: { step: Step; code: string } = { step: "enrol", code: "insufficient_aal" };

it("never lets a session raised by a since-removed factor reach HR", async () => {
  const hr = await createTestUser("hr", "probe");
  const client = publicClient();
  const signedIn = await client.auth.signInWithPassword({ email: hr.email, password: hr.password });
  expect(signedIn.error).toBeNull();
  const closed = (step: Step, error: unknown) => {
    expect(isAuthApiError(error), step).toBe(true);
    expect({ step, code: (error as { code?: string }).code }).toEqual(closingStep);
  };

  // 1. A factor of the password holder's own, at aal1.
  const enrolled = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: "probe" });
  if (enrolled.error) return closed("enrol", enrolled.error);

  // 2. Verified, which raises the session to aal2.
  const secret = base32Decode(enrolled.data.totp.secret);
  const verified = await client.auth.mfa.challengeAndVerify({
    factorId: enrolled.data.id,
    code: totpCode(secret, currentStep()),
  });
  if (verified.error) return closed("verify", verified.error);
  const raised = (await client.auth.getSession()).data.session as Session;
  expect(aalOf(raised)).toBe("aal2");
  // While the untrusted factor exists, the rule refuses: reset-needed.
  const browser = sessionBrowserFor({ user: hr, client, session: raised });
  expect((await browser.get("/api/admin/access")).status).toBe(403);

  // 3. The factor removed again.
  const removed = await client.auth.mfa.unenroll({ factorId: enrolled.data.id });
  if (removed.error) return closed("unenrol", removed.error);

  // 4. The session that factor raised, as it was, and refreshed: neither may reach HR.
  const sameToken = await browser.get("/api/admin/access");
  expect(sameToken.status, "the raised token outlived its factor").not.toBe(200);
  const refreshed = await client.auth.refreshSession();
  if (!refreshed.error && refreshed.data.session) {
    const again = sessionBrowserFor({ user: hr, client, session: refreshed.data.session });
    const answer = await again.get("/api/admin/access");
    expect(answer.status, "a refreshed session outlived its factor").not.toBe(200);
  }
  expect(
    { step: "session", code: "refused by the application" },
    "the path stayed open to the session read",
  ).toEqual(closingStep);
});

/*
 * What the setup page leans on: an aal1 session of an account with no verified factor may remove
 * its own unverified factor, so a second start can clear the first one's and enrol again. If Auth
 * ever refuses, the page fails closed (it says unavailable and shows nothing); this pins the rule.
 */
it("lets an aal1 session with no verified factor remove its unverified factor and enrol again", async () => {
  const hr = await createTestUser("hr", "probe-enrol", { secondFactor: false });
  const client = publicClient();
  const signedIn = await client.auth.signInWithPassword({ email: hr.email, password: hr.password });
  expect(signedIn.error).toBeNull();

  const first = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: "probe first" });
  expect(first.error).toBeNull();
  const removed = await client.auth.mfa.unenroll({ factorId: first.data!.id });
  expect(removed.error).toBeNull();
  const listed = await client.auth.mfa.listFactors();
  expect(listed.error).toBeNull();
  expect(listed.data!.all.map(({ id }) => id)).not.toContain(first.data!.id);

  const second = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: "probe second" });
  expect(second.error).toBeNull();
  expect(second.data!.id).not.toBe(first.data!.id);
  // Nothing was verified: the session is still aal1.
  expect(aalOf((await client.auth.getSession()).data.session as Session)).toBe("aal1");
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
