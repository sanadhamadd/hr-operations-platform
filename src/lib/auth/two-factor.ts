import {
  accessDeniedPath,
  decideAccess,
  homePathFor,
  loginPath,
  twoFactorPath,
  unavailablePath,
  unhandledDecision,
  type Assurance,
  type Viewer,
} from "./access";
import { safeReturnTo, setPasswordPath } from "./redirect";
import type { PasswordExpiry, SecondFactorStatus } from "./session";

/*
 * Who the second-factor challenge serves, decided from the verified session alone: the page and
 * its POST both call challengeGate on a fresh read, so a decision that changed since the page
 * loaded is refused before any verify. Nothing in the request chooses the factor or widens where
 * the member may return to.
 */

export type ChallengeGate =
  | {
      kind: "challenge";
      /** The factor to challenge, chosen here; a factorId in the form is never read. */
      factorId: string;
      /** The account the page counter is kept for. */
      accountId: string;
      /** Where to go after a verify: the checked return target, else the member's home. */
      returnTo: string;
    }
  /** Nothing to challenge here: go to `to` without calling Auth. */
  | { kind: "redirect"; to: string };

/**
 * The gate for one request. `returnTo` and `fresh` come from the request; `returnTo` is only ever
 * narrowed by safeReturnTo. The password form is a target only when the member was sent here for
 * a fresh code, or is an HR recovery session waiting on its challenge, as its verified amr says;
 * the form checks its own gate again either way.
 */
export function challengeGate(
  viewer: Viewer | null,
  { returnTo, fresh = false }: { returnTo?: unknown; fresh?: boolean } = {},
): ChallengeGate {
  const decision = decideAccess(viewer, "employee");
  switch (decision) {
    case "unauthenticated":
      return { kind: "redirect", to: loginPath };
    case "unavailable":
      return { kind: "redirect", to: unavailablePath };
    case "no-membership":
    case "disabled":
    case "forbidden":
      return { kind: "redirect", to: accessDeniedPath };
    case "second-factor": {
      const assurance = viewer!.assurance;
      // Only "challenge" has a trusted factor to prove; enrol and reset-needed stay refused. In
      // that state every verified factor is a trusted TOTP factor (the policy's rule), so any of
      // them is a trusted one.
      const factorId = assurance?.totpFactorIds[0];
      if (viewer!.reason !== "challenge" || !factorId) {
        return { kind: "redirect", to: accessDeniedPath };
      }
      return {
        kind: "challenge",
        factorId,
        accountId: viewer!.userId,
        returnTo: safeReturnTo(returnTo, homePathFor("hr"), {
          allowSetPassword: fresh || assurance.recovery,
        }),
      };
    }
    case "allow": {
      const assurance = viewer!.assurance;
      const target = safeReturnTo(returnTo, homePathFor(viewer!.membership!.role), {
        allowSetPassword: fresh,
      });
      const factorId = assurance?.totpFactorIds[0];
      // A member with capabilities is challenged only when there is something to raise: a TOTP
      // factor at aal1, or a fresh proof asked for at aal2. HR capabilities already mean every
      // verified factor is trusted.
      if (!factorId || (assurance.aal === "aal2" && !fresh)) {
        return { kind: "redirect", to: target };
      }
      return { kind: "challenge", factorId, accountId: viewer!.userId, returnTo: target };
    }
    default:
      return unhandledDecision(decision);
  }
}

/**
 * How recent a code must be for a change that needs a fresh one, in seconds: the one limit every
 * such change uses, unless it names its own.
 */
export const freshProofSeconds = 300;

/** How recent a code must be for a member who holds an authenticator to change the password. */
export const passwordFreshSeconds = freshProofSeconds;

/**
 * Whether the session proved a TOTP code at most `maxAgeSeconds` ago, at aal2: the one age check,
 * for password changes and for HR actions alike. `now` is in seconds since the epoch.
 */
export function freshProof(
  assurance: Assurance | undefined,
  maxAgeSeconds: number,
  now: number = Date.now() / 1000,
): boolean {
  const at = assurance?.freshTotpAt;
  if (assurance?.aal !== "aal2" || typeof at !== "number") return false;
  return now - at <= maxAgeSeconds;
}

/** The challenge that always asks for a code, then returns to `returnTo` (checked again there). */
export function freshChallengePath(returnTo: string): string {
  return `${twoFactorPath}?${new URLSearchParams({ reason: "fresh", returnTo })}`;
}

export type PasswordChangeGate =
  /** The change may go ahead; with `passwordExpiry`, only once that allowance is used up. */
  { kind: "allow"; passwordExpiry?: PasswordExpiry } | { kind: "redirect"; to: string };

/**
 * Who may change their password, and how, decided from the session's second-factor status alone.
 * The password form (GET /auth/set-password), its POST (/auth/update-password) and a reset link
 * (/auth/confirm) all ask it:
 * - an employee or manager with no authenticator, an HR member never enrolled (the invitation's
 *   first password) and an account refused for its membership change it at aal1;
 * - anyone holding an authenticator (an employee's or manager's own, or an HR member's trusted
 *   one) needs a code from the last five minutes: the form sends them to the challenge and back,
 *   the POST refuses with ?error=reauthenticate;
 * - an HR member enrolling again after a reset is refused, unless the reset expired the password,
 *   the session came from a reset link and the deadline has not passed: then once;
 * - an HR member whose factors are not trusted (reset-needed) is refused.
 * No session goes to sign in and an outage to /unavailable, so nothing is allowed unread.
 */
export function passwordChangeGate(
  viewer: Viewer | null,
  status: SecondFactorStatus | null,
  { submit = false, now = Date.now() / 1000 }: { submit?: boolean; now?: number } = {},
): PasswordChangeGate {
  if (!viewer) return { kind: "redirect", to: loginPath };
  if (viewer.refusal === "unavailable" || !viewer.assurance) {
    return { kind: "redirect", to: unavailablePath };
  }
  if (!status) return { kind: "allow" };
  const needsFresh = (): PasswordChangeGate => {
    if (freshProof(status, passwordFreshSeconds, now)) return { kind: "allow" };
    return {
      kind: "redirect",
      to: submit ? `${setPasswordPath}?error=reauthenticate` : freshChallengePath(setPasswordPath),
    };
  };
  switch (status.state) {
    case "ok":
      return status.isHr || status.totpFactorIds.length > 0 ? needsFresh() : { kind: "allow" };
    case "challenge":
      return needsFresh();
    case "enrol": {
      if (status.registryEntry === "none") return { kind: "allow" };
      const expiry = status.passwordExpiry;
      if (status.recovery && expiry && expiry.expiresAt.getTime() > now * 1000) {
        return { kind: "allow", passwordExpiry: expiry };
      }
      return { kind: "redirect", to: accessDeniedPath };
    }
    case "reset-needed":
      return { kind: "redirect", to: accessDeniedPath };
    default:
      return unhandledState(status.state);
  }
}

function unhandledState(state: never): never {
  throw new Error(`Unhandled second-factor state: ${String(state)}`);
}

/** Auth's error code once the guessing bound has locked a factor. */
export const lockedCode = "mfa_verification_rejected";

/** The one message for a wrong, expired or reused code; it never says which. */
export const wrongCodeMessage =
  "That code did not work. Enter the current code from your authenticator app.";

export const limitedMessage =
  "Too many codes did not work. Wait 15 minutes and try again, or contact the HR team.";

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
