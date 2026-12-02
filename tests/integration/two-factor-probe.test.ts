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
 * Hunter T10a1c M1, a permanent pinned probe: can an aal2 session outlive the factor that raised
 * it? A password holder signs in (aal1), adds and verifies a factor of their own (aal2), removes
 * it, and keeps the session, leaving only the member's trusted factor. If that session were still
 * allowed, the rule would be reading an aal2 claim that no trusted factor raised.
 *
 * Every step the Auth server refuses closes the path, and the probe records where. If the session
 * survives and is allowed, the test fails: T10a2 does not merge until the Manager chooses how to
 * tie the rule to the factor that raised the session (B's T10a2 note 3).
 */

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

const currentStep = () => Math.floor(Date.now() / 30_000);

it("never lets a session raised by a since-removed factor reach HR", async () => {
  const hr = await createTestUser("hr", "probe");
  const client = publicClient();
  const signedIn = await client.auth.signInWithPassword({ email: hr.email, password: hr.password });
  expect(signedIn.error).toBeNull();

  // 1. A factor of the password holder's own, at aal1.
  const enrolled = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: "probe" });
  if (enrolled.error) {
    expect(isAuthApiError(enrolled.error)).toBe(true);
    return;
  }

  // 2. Verified, which raises the session to aal2.
  const secret = base32Decode(enrolled.data.totp.secret);
  const verified = await client.auth.mfa.challengeAndVerify({
    factorId: enrolled.data.id,
    code: totpCode(secret, currentStep()),
  });
  if (verified.error) {
    expect(isAuthApiError(verified.error)).toBe(true);
    return;
  }
  const raised = (await client.auth.getSession()).data.session as Session;
  expect(aalOf(raised)).toBe("aal2");
  // While the untrusted factor exists, the rule refuses: reset-needed.
  const browser = sessionBrowserFor({ user: hr, client, session: raised });
  expect((await browser.get("/api/admin/access")).status).toBe(403);

  // 3. The factor removed again.
  const removed = await client.auth.mfa.unenroll({ factorId: enrolled.data.id });
  if (removed.error) {
    expect(isAuthApiError(removed.error)).toBe(true);
    return;
  }

  // 4. The session that factor raised, as it was, and refreshed: neither may reach HR.
  const sameToken = await browser.get("/api/admin/access");
  expect(sameToken.status, "M1: the raised token outlived its factor").not.toBe(200);
  const refreshed = await client.auth.refreshSession();
  if (!refreshed.error && refreshed.data.session) {
    const again = sessionBrowserFor({ user: hr, client, session: refreshed.data.session });
    const answer = await again.get("/api/admin/access");
    expect(answer.status, "M1: a refreshed session outlived its factor").not.toBe(200);
  }
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
