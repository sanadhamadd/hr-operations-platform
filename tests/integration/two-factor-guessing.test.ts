import { isAuthApiError } from "@supabase/supabase-js";
import { afterAll, expect, it } from "vitest";

import { nextCode, wrongCode } from "./factor-trust";
import {
  createTestUser,
  deleteTestUsers,
  enrolledFactorOf,
  expectNoCredentialLeaks,
  factorIdsOf,
  publicClient,
} from "./support";

/*
 * What bounds guessing an authenticator code (H1). Someone with the password holds an aal1 session
 * and the publishable key, so they can call MFA challenge and verify on the Auth server directly
 * and never touch this application. The only bound is the Auth server's own limit, which
 * supabase/config.toml cannot set; this test is the evidence that it exists.
 *
 * Stop condition (Hunter T10a2 v2 N1): if no 429 arrives within 60 wrong guesses, the build stops
 * and the Manager escalates to the owner. This test is never weakened or dropped.
 *
 * The limit is per IP address and the suite shares one, so the test waits the window out before
 * it ends, leaving later files a full allowance.
 */

const maxGuesses = 60;
const windowWaitMs = 65_000;

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it(
  "refuses wrong codes sent straight to Auth with 429 within 60 guesses, then the right one too",
  { timeout: 300_000 },
  async () => {
    const hr = await createTestUser("hr", "guessing");
    const factor = enrolledFactorOf(hr);
    const [factorId] = factorIdsOf(hr.userId);
    const client = publicClient();
    const signedIn = await client.auth.signInWithPassword({
      email: hr.email,
      password: hr.password,
    });
    expect(signedIn.error).toBeNull();

    /** One direct attempt: challenge then verify, as a guessing script would. */
    async function attempt(code: string) {
      const challenge = await client.auth.mfa.challenge({ factorId });
      if (challenge.error) return challenge.error;
      const verify = await client.auth.mfa.verify({
        factorId,
        challengeId: challenge.data.id,
        code,
      });
      return verify.error;
    }
    const limited = (error: unknown) => isAuthApiError(error) && error.status === 429;

    let guesses = 0;
    let limitedAt: number | null = null;
    while (guesses < maxGuesses) {
      guesses += 1;
      const error = await attempt(wrongCode(factor));
      if (limited(error)) {
        limitedAt = guesses;
        break;
      }
      expect(isAuthApiError(error) && error.code, `guess ${guesses}`).toBe(
        "mfa_verification_failed",
      );
    }
    expect(limitedAt, "no 429 within 60 wrong guesses: stop and escalate (N1)").not.toBeNull();

    // While limited, the correct code is refused too: the limit, not the wrong codes, stops it.
    expect(limited(await attempt(await nextCode(factor)))).toBe(true);

    // Wait the window out, then the correct code succeeds again (the positive control).
    let recovered: unknown = "not tried";
    for (let round = 0; round < 3 && recovered !== null; round += 1) {
      await wait(windowWaitMs);
      recovered = await attempt(await nextCode(factor));
    }
    expect(recovered).toBeNull();
  },
);

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
