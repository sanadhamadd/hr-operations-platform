import "server-only";

import { isAuthApiError } from "@supabase/supabase-js";

import {
  accessDeniedPath,
  decideAccess,
  homePathFor,
  loginPath,
  secondFactorPath,
  unavailablePath,
  type Viewer,
} from "@/lib/auth/access";
import { ChallengeFailures } from "@/lib/auth/challenge-limit";
import { lockedCode } from "@/lib/auth/two-factor";
import type { VerifiedSession } from "@/lib/auth/verified-session";
import type { EnrolmentUse } from "@/lib/data/access/enrolment";

/**
 * The authenticator setup steps, run through the member's own Auth session. The QR code and the
 * secret exist only in the answer to the start; nothing here logs, stores or redirects with them.
 */

/** Setup codes refused, per account, as challenge codes are counted: in memory, never audited. */
export const enrolmentFailures = new ChallengeFailures();

export type EnrolGate = { kind: "enrol"; accountId: string } | { kind: "redirect"; to: string };

/** The page serves an HR member in state "enrol" alone; anyone else goes where they belong. */
export function enrolGate(viewer: Viewer | null): EnrolGate {
  const decision = decideAccess(viewer, "employee");
  switch (decision) {
    case "unauthenticated":
      return { kind: "redirect", to: loginPath };
    case "unavailable":
      return { kind: "redirect", to: unavailablePath };
    case "allow":
      return { kind: "redirect", to: homePathFor(viewer!.membership!.role) };
    case "second-factor":
      return viewer!.reason === "enrol"
        ? { kind: "enrol", accountId: viewer!.userId }
        : { kind: "redirect", to: secondFactorPath(viewer!.reason) };
    default:
      return { kind: "redirect", to: accessDeniedPath };
  }
}

/**
 * A member whose new authenticator waits on an operator's confirmation: the page shows them that
 * once their verify has raised the session, instead of sending them away. Wording only: the actions
 * still refuse them (enrolGate), and nothing else reads it.
 */
export function awaitingOperator(viewer: Viewer | null): boolean {
  return (
    viewer?.refusal === "second-factor" &&
    viewer.reason === "reset-needed" &&
    viewer.awaitingConfirmation === true
  );
}

/** The member's Auth client: only the calls the steps make. */
export type MemberMfa = {
  listFactors(): Promise<{
    data: { all: { id: string; status: string }[] } | null;
    error: unknown;
  }>;
  unenroll(params: { factorId: string }): Promise<{ error: unknown }>;
  enroll(params: { factorType: "totp"; friendlyName: string }): Promise<{
    data: { id: string; totp: { qr_code: string; secret: string } } | null;
    error: unknown;
  }>;
  challengeAndVerify(params: { factorId: string; code: string }): Promise<{ error: unknown }>;
};

export type EnrolmentSteps = {
  session: VerifiedSession;
  viewer: Viewer | null;
  mfa: MemberMfa;
  checkEnrolmentCode(session: VerifiedSession, code: string): Promise<{ grantId: string } | null>;
  recordEnrolmentUse(
    session: VerifiedSession,
    use: { grantId: string; factorId: string },
  ): Promise<"recorded" | "refused">;
  currentEnrolmentUse(session: VerifiedSession): Promise<EnrolmentUse | null>;
  recordFactorEnrolled(
    session: VerifiedSession,
    enrolled: { grantId: string; factorId: string },
  ): Promise<void>;
  /** Drops this browser's session cookies, once Auth has ended every session. */
  signOutLocally(): Promise<void>;
  now?: () => Date;
};

export type StartResult =
  | { kind: "refused" | "limited" | "unavailable" }
  | { kind: "redirect"; to: string }
  | { kind: "started"; qrImage: string; secret: string };

export type VerifyResult =
  | { kind: "wrong" | "limited" | "expired" | "unavailable" | "verified" }
  | { kind: "redirect"; to: string };

const svgPrefix = "data:image/svg+xml;utf-8,";

/**
 * An SVG document as Auth writes it: an optional XML declaration and comments, then the <svg>
 * element. Nothing else may come first: no DOCTYPE, no processing instruction, no other element.
 */
const svgDocument = /^\s*(?:<\?xml\s[^<>?]*\?>\s*)?(?:<!--(?:(?!--)[\s\S])*-->\s*)*<svg[\s>]/;

/**
 * The QR as an image source. The client hands back raw, unencoded SVG behind a data: prefix, which
 * a "#" in the markup would cut short; it is sent base64-encoded instead, and only ever as an image.
 */
export function qrImageSource(qrCode: string): string | null {
  if (!qrCode.startsWith(svgPrefix)) return null;
  const svg = qrCode.slice(svgPrefix.length);
  if (!svgDocument.test(svg)) return null;
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

/** Where the outcome of a failed Auth or data call goes: never further, never a factor left. */
const failed = (step: string, error: unknown) => {
  console.error(
    `Authenticator setup ${step} failed: ${error instanceof Error ? error.name : "unknown"}`,
  );
  return { kind: "unavailable" } as const;
};

/**
 * Checks the code, removes the member's own unverified factors, enrols one, and spends the code on
 * it. If the use isn't recorded, the new factor is removed again and nothing is shown.
 */
export async function startEnrolment(steps: EnrolmentSteps, code: string): Promise<StartResult> {
  const gate = enrolGate(steps.viewer);
  if (gate.kind === "redirect") return gate;
  if (!enrolmentFailures.allows(gate.accountId)) return { kind: "limited" };

  let grant: { grantId: string } | null;
  try {
    // Codes are lowercase hex: a copy typed in capitals or with spaces is the same code. Anything
    // else stays as typed, and the data side refuses it like any other wrong code.
    grant = await steps.checkEnrolmentCode(steps.session, code.replace(/\s+/g, "").toLowerCase());
  } catch (error) {
    return failed("code check", error);
  }
  if (!grant) {
    enrolmentFailures.recordFailure(gate.accountId);
    return { kind: "refused" };
  }

  const listed = await steps.mfa.listFactors().catch((error: unknown) => ({ data: null, error }));
  if (listed.error || !listed.data) return failed("factor list", listed.error);
  for (const factor of listed.data.all.filter(({ status }) => status === "unverified")) {
    const removed = await steps.mfa
      .unenroll({ factorId: factor.id })
      .catch((error: unknown) => ({ error }));
    if (removed.error) return failed("stale factor removal", removed.error);
  }

  const day = (steps.now?.() ?? new Date()).toISOString().slice(0, 10);
  const enrolled = await steps.mfa
    .enroll({ factorType: "totp", friendlyName: `authenticator ${day}` })
    .catch((error: unknown) => ({ data: null, error }));
  if (enrolled.error || !enrolled.data) return failed("enrol", enrolled.error);
  const factorId = enrolled.data.id;
  const removeNew = () => steps.mfa.unenroll({ factorId }).catch(() => undefined);

  const qrImage = qrImageSource(enrolled.data.totp.qr_code);
  if (!qrImage) {
    await removeNew();
    return failed("QR code", null);
  }
  let recorded: "recorded" | "refused";
  try {
    recorded = await steps.recordEnrolmentUse(steps.session, { grantId: grant.grantId, factorId });
  } catch (error) {
    await removeNew();
    return failed("use record", error);
  }
  if (recorded !== "recorded") {
    await removeNew();
    return { kind: "refused" };
  }
  return { kind: "started", qrImage, secret: enrolled.data.totp.secret };
}

const totpPattern = /^[0-9]{6}$/;
const wrongTotp = new Set(["mfa_verification_failed", "mfa_challenge_expired"]);

/** Verifies the factor the member's use record names, never one the form names, then audits it. */
export async function verifyEnrolment(steps: EnrolmentSteps, totp: string): Promise<VerifyResult> {
  const gate = enrolGate(steps.viewer);
  if (gate.kind === "redirect") return gate;
  if (!enrolmentFailures.allows(gate.accountId)) return { kind: "limited" };
  // Many apps show the code as "123 456": spaces are dropped, nothing else is changed.
  const code = totp.replace(/\s+/g, "");
  if (!totpPattern.test(code)) return { kind: "wrong" };

  let use: EnrolmentUse | null;
  try {
    use = await steps.currentEnrolmentUse(steps.session);
  } catch (error) {
    return failed("use read", error);
  }
  if (!use) return { kind: "expired" };

  const verified = await steps.mfa
    .challengeAndVerify({ factorId: use.factorId, code })
    .catch((error: unknown) => ({ error }));
  if (verified.error) {
    const error = verified.error;
    if (isAuthApiError(error) && error.code && wrongTotp.has(error.code)) {
      enrolmentFailures.recordFailure(gate.accountId);
      return { kind: "wrong" };
    }
    // The hook locked the factor and Auth has ended every session: drop this browser's cookies too,
    // and say why at sign-in, as the challenge does. Nothing is counted here.
    if (isAuthApiError(error) && error.status === 403 && error.code === lockedCode) {
      await steps.signOutLocally().catch(() => undefined);
      return { kind: "redirect", to: `${loginPath}?error=second-factor-locked` };
    }
    if (isAuthApiError(error) && error.status === 429) return { kind: "limited" };
    // The factor is gone, such as removed by a second start racing this one: start again.
    if (isAuthApiError(error) && error.code === "mfa_factor_not_found") return { kind: "expired" };
    return failed("verify", error);
  }
  try {
    await steps.recordFactorEnrolled(steps.session, {
      grantId: use.grantId,
      factorId: use.factorId,
    });
  } catch (error) {
    // The factor is verified but has no audit event; the member is told unavailable, and a reload
    // shows them waiting on an operator, who confirms it from the use record.
    return failed("audit", error);
  }
  return { kind: "verified" };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
