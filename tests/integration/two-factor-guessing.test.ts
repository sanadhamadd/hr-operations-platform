import { execFileSync } from "node:child_process";

import { isAuthApiError, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, expect, it } from "vitest";

import { aalOf, nextCode, wrongCode, type EnrolledFactor } from "./factor-trust";
import {
  createTestUser,
  deleteTestUsers,
  enrolledFactorOf,
  expectNoCredentialLeaks,
  factorIdsOf,
  publicClient,
  type TestUser,
} from "./support";

/*
 * What bounds guessing an authenticator code (H1, T10a2c). Someone with the password holds an aal1
 * session and the publishable key, so they can call MFA challenge and verify on the Auth server
 * directly and never touch this application. The Auth server applies no limit of its own there
 * (T10a2 N1); the MFA verification attempt hook (auth_hooks.mfa_verification_attempt) is the bound.
 * A refusal ends every session of the member, so each later attempt signs in again.
 *
 * Auth calls the hook as supabase_auth_admin, the only role granted it; the database tests run the
 * rule as postgres, which may not take that role. So the recorded count of five before the sixth
 * guess, and the refusal after it, are the proof that the rule runs as Auth's role (decisions.md).
 */

const maxGuesses = 60;
/** Auth's error code once the hook has locked a factor. */
const lockedCode = "mfa_verification_rejected";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

/** The failures the hook holds for a factor, read as the database owner, not through any API. */
function recordedFailures(factorId: string): number {
  if (!uuidPattern.test(factorId)) throw new Error("Not a factor id.");
  const output = execFileSync(
    "docker",
    [
      "exec",
      "supabase_db_hr-operations-platform",
      "psql",
      "-U",
      "postgres",
      "-d",
      "postgres",
      "-At",
      "-c",
      `select count(*) from auth_hooks.mfa_failed_verifications where factor_id = '${factorId}'`,
    ],
    { encoding: "utf8" },
  );
  return Number(output.trim());
}

async function signedIn(user: TestUser): Promise<SupabaseClient> {
  const client = publicClient();
  const { error } = await client.auth.signInWithPassword({
    email: user.email,
    password: user.password,
  });
  expect(error).toBeNull();
  return client;
}

/** One direct attempt: challenge then verify, as a guessing script would. */
async function attempt(client: SupabaseClient, factorId: string, code: string) {
  const challenge = await client.auth.mfa.challenge({ factorId });
  if (challenge.error) return challenge.error;
  const verify = await client.auth.mfa.verify({ factorId, challengeId: challenge.data.id, code });
  return verify.error;
}

const locked = (error: unknown) =>
  isAuthApiError(error) && error.status === 403 && error.code === lockedCode;

it(
  "locks a factor after five wrong codes sent straight to Auth, refusing even the right one",
  { timeout: 120_000 },
  async () => {
    const hr = await createTestUser("hr", "guessing");
    const factor: EnrolledFactor = enrolledFactorOf(hr);
    const [factorId] = factorIdsOf(hr.userId);
    const elsewhere = await signedIn(hr);
    const guesser = await signedIn(hr);

    let guesses = 0;
    let lockedAt: number | null = null;
    while (guesses < maxGuesses) {
      if (guesses === 5) {
        // B's T10a2c note 1: the hook has recorded exactly the five failures before the sixth.
        expect(recordedFailures(factorId)).toBe(5);
      }
      guesses += 1;
      const error = await attempt(guesser, factorId, wrongCode(factor));
      if (locked(error)) {
        lockedAt = guesses;
        break;
      }
      expect(isAuthApiError(error) && error.code, `guess ${guesses}`).toBe(
        "mfa_verification_failed",
      );
    }
    expect(lockedAt, "the hook must refuse within 60 wrong guesses").toBe(6);
    // A refused wrong code is recorded too, so a sustained attack stays locked.
    expect(recordedFailures(factorId)).toBe(6);

    // The refusal signed the member out everywhere: the other session cannot be refreshed.
    const { error: refreshError } = await elsewhere.auth.refreshSession();
    expect(refreshError).not.toBeNull();

    // While locked, the correct code is refused too, and the session stays at aal1.
    const again = await signedIn(hr);
    expect(locked(await attempt(again, factorId, await nextCode(factor)))).toBe(true);
    const { data } = await again.auth.getSession();
    if (data.session) expect(aalOf(data.session)).toBe("aal1");
    expect(recordedFailures(factorId)).toBe(6);
  },
);

it(
  "leaves another factor alone: its first correct code succeeds",
  { timeout: 60_000 },
  async () => {
    const other = await createTestUser("hr", "guessing-other");
    const [factorId] = factorIdsOf(other.userId);
    const client = await signedIn(other);
    expect(await attempt(client, factorId, await nextCode(enrolledFactorOf(other)))).toBeNull();
    const { data } = await client.auth.getSession();
    expect(aalOf(data.session!)).toBe("aal2");
    expect(recordedFailures(factorId)).toBe(0);
  },
);

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
