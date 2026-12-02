import {
  accessDeniedPath,
  decideAccess,
  homePathFor,
  loginPath,
  secondFactorPath,
  unavailablePath,
  unhandledDecision,
  type Viewer,
} from "./access";
import { safeReturnTo, setPasswordPath } from "./redirect";

/*
 * Who the second-factor challenge serves, decided from the verified session alone: the page and
 * its POST both call challengeGate on a fresh read, so a decision that changed since the page
 * loaded is refused before any verify (L2). Nothing in the request chooses the factor or widens
 * where the member may return to.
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
 * narrowed by safeReturnTo, and the password form is a target only for an HR recovery session
 * waiting on its challenge (B's T10a2 note 1), as its verified amr says.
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
      // them is a trusted one (B's T10a2 note 6).
      const factorId = assurance?.totpFactorIds[0];
      if (viewer!.reason !== "challenge" || !factorId) {
        return { kind: "redirect", to: accessDeniedPath };
      }
      return {
        kind: "challenge",
        factorId,
        accountId: viewer!.userId,
        returnTo: safeReturnTo(returnTo, homePathFor("hr"), {
          allowSetPassword: assurance.recovery,
        }),
      };
    }
    case "allow": {
      const assurance = viewer!.assurance;
      const target = safeReturnTo(returnTo, homePathFor(viewer!.membership!.role));
      const factorId = assurance?.totpFactorIds[0];
      // A member with capabilities is challenged only when there is something to raise: a TOTP
      // factor at aal1, or a fresh proof asked for at aal2 (M2). HR capabilities already mean
      // every verified factor is trusted.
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
 * Where a password change must go first, or null when it may go ahead. Auth refuses a password
 * change at aal1 once an account has a verified factor, so an HR member waiting on the challenge
 * proves it first and comes back to the form; one whose factors are not trusted (reset-needed)
 * may not change it at all (Hunter T10a1c L1). An HR member with no factor yet (enrol) keeps the
 * invitation's first password at aal1 until T10a2b's route table decides that cell.
 */
export function passwordChangeDetour(viewer: Viewer | null): string | null {
  if (viewer?.refusal !== "second-factor") return null;
  if (viewer.reason === "enrol") return null;
  return secondFactorPath(viewer.reason, setPasswordPath);
}

/** The one message for a wrong, expired or reused code; it never says which. */
export const wrongCodeMessage =
  "That code did not work. Enter the current code from your authenticator app.";

export const limitedMessage =
  "Too many codes did not work. Wait 15 minutes and try again, or contact the HR team.";

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
