import { createHmac } from "node:crypto";

import type { Session, SupabaseClient } from "@supabase/supabase-js";

/*
 * A real second factor for HR test accounts (T10a1b): RFC 6238 codes, and enrolment and challenge
 * through the Auth API with the account's own publishable-key client, as an authenticator app and
 * the sign-in page would. It reads no injected value, so global-setup can use it for the root HR
 * as support.ts does for every other HR account. Trust is written by the provisioner
 * (trustFactors), never here.
 */

const stepSeconds = 30;
const digits = 6;

/** Decodes RFC 4648 base32, as authenticator secrets are written; padding and case are ignored. */
export function base32Decode(text: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const character of text.replace(/=+$/, "").toUpperCase()) {
    const index = alphabet.indexOf(character);
    if (index < 0) throw new Error("The secret is not base32.");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

/** The RFC 6238 code (HMAC-SHA1, six digits) for a time step of `stepSeconds`. */
export function totpCode(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = createHmac("sha1", secret).update(counter).digest();
  const offset = hash[hash.length - 1] & 0x0f;
  const binary = hash.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, "0");
}

const currentStep = () => Math.floor(Date.now() / 1000 / stepSeconds);

/** A verified TOTP factor and the last time step whose code was used for it. */
export type EnrolledFactor = { factorId: string; secret: string; lastStep: number };

/**
 * The next code for the factor, as an authenticator app would show it. Each code is for a step
 * later than the last one used, so no code is presented twice: the current step, else the next
 * one (the Auth server accepts one step of skew), and only past that does it wait for time to
 * catch up.
 */
export async function nextCode(factor: EnrolledFactor): Promise<string> {
  const step = Math.max(currentStep(), factor.lastStep + 1);
  const waitMs = (step - 1) * stepSeconds * 1000 - Date.now();
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs + 50));
  factor.lastStep = step;
  return totpCode(base32Decode(factor.secret), step);
}

/** A six-digit code that is none of the factor's codes for the steps around now. */
export function wrongCode(factor: EnrolledFactor): string {
  const secret = base32Decode(factor.secret);
  const near = new Set([-1, 0, 1, 2].map((offset) => totpCode(secret, currentStep() + offset)));
  for (let n = 0; ; n += 1) {
    const candidate = String(n).padStart(digits, "0");
    if (!near.has(candidate)) return candidate;
  }
}

/** Proves the factor on a client signed in with a password, raising its session to aal2. */
export async function challengeToAal2(
  client: SupabaseClient,
  factor: EnrolledFactor,
): Promise<Session> {
  const code = await nextCode(factor);
  const challenge = await client.auth.mfa.challenge({ factorId: factor.factorId });
  if (challenge.error)
    throw new Error(`Could not challenge the factor: ${challenge.error.message}`);
  const verified = await client.auth.mfa.verify({
    factorId: factor.factorId,
    challengeId: challenge.data.id,
    code,
  });
  if (verified.error) throw new Error(`Could not verify the factor: ${verified.error.message}`);
  const { data } = await client.auth.getSession();
  if (!data.session) throw new Error("The verified client holds no session.");
  return data.session;
}

/**
 * Enrols a TOTP factor for the account signed in on `client` and verifies it once, which is what
 * makes Supabase mark it verified. Returns the factor and the client's aal2 session.
 */
export async function enrolTotp(
  client: SupabaseClient,
): Promise<{ factor: EnrolledFactor; session: Session }> {
  const enrolled = await client.auth.mfa.enroll({ factorType: "totp" });
  if (enrolled.error) throw new Error(`Could not enrol a factor: ${enrolled.error.message}`);
  // The secret is not enumerable, so a failed assertion or a logged factor does not print it
  // (Hunter T10a1b L3); the leak check still looks for it everywhere.
  const factor = Object.defineProperty({ factorId: enrolled.data.id, lastStep: 0 }, "secret", {
    value: enrolled.data.totp.secret,
    enumerable: false,
  }) as EnrolledFactor;
  return { factor, session: await challengeToAal2(client, factor) };
}

/** The assurance level a session's access token claims. */
export function aalOf(session: Session): unknown {
  const payload = session.access_token.split(".")[1] ?? "";
  return (JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { aal?: unknown }).aal;
}

/** The amr methods of a session's access token, as Auth recorded them. */
export function amrMethodsOf(session: Session): string[] {
  const payload = session.access_token.split(".")[1] ?? "";
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    amr?: { method: string }[];
  };
  return (claims.amr ?? []).map((entry) => entry.method);
}

/** What the fresh challenge needs from a test browser: a page read and a form post. */
type ChallengeBrowser = {
  get(path: string): Promise<{ status: number; body: string; location?: string | null }>;
  postForm(
    path: string,
    fields: Record<string, string>,
  ): Promise<{ status: number; location?: string | null }>;
};

/**
 * Passes the fresh challenge as a member would: the challenge page for `returnTo` (its address is
 * `challenge`, built by the caller from freshChallengePath), then a new code, which must lead
 * straight back to `returnTo` with no loop. It throws rather than asserting, since global setup
 * loads this file too.
 */
export async function passFreshChallenge(
  browser: ChallengeBrowser,
  factor: EnrolledFactor,
  { challenge, returnTo }: { challenge: string; returnTo: string },
): Promise<void> {
  const page = await browser.get(challenge);
  const hidden = [`name="returnTo" value="${returnTo}"`, 'name="reason" value="fresh"'];
  if (page.status !== 200 || !hidden.every((field) => page.body.includes(field))) {
    throw new Error(`The fresh challenge for ${returnTo} did not open (${page.status}).`);
  }
  const verified = await browser.postForm("/auth/two-factor/verify", {
    code: await nextCode(factor),
    returnTo,
    reason: "fresh",
  });
  if (verified.location !== returnTo) {
    throw new Error(`The fresh challenge led to ${verified.location}, not ${returnTo}.`);
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
