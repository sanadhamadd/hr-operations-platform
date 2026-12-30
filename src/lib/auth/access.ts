export type MemberRole = "employee" | "manager" | "hr";
export type MembershipStatus = "active" | "disabled";

export type Membership = {
  role: MemberRole;
  status: MembershipStatus;
};

/**
 * Why a signed-in user may not use the platform, as the session found it. "second-factor": an HR
 * member whose second factor is not in order; the reason says which step is missing.
 */
export type Refusal = "no-membership" | "disabled" | "second-factor" | "unavailable";

/**
 * The signed-in user. The membership always comes from the database, never from the request: it is
 * present only when the user's capabilities were resolved, and refusal says why they were not.
 */
export type Viewer = {
  userId: string;
  email: string;
  membership: Membership | null;
  refusal: Refusal | null;
  /** The finer reason behind a refusal, such as "left" or a second-factor state. */
  reason?: string;
  /** For HR: what the trust registry holds for the session's factors. */
  registryEntry?: "none" | "trusted" | "reset";
  /**
   * On a second-factor refusal: an authenticator set up with a one-time code is waiting for an
   * operator to confirm it. Wording only; it never grants access.
   */
  awaitingConfirmation?: boolean;
  /** The resolved capabilities, opaque here; access is allowed only when they are present. */
  capabilities?: object;
  /** How the session was signed in, from the verified session; absent without one. */
  assurance?: Assurance;
};

/**
 * What the verified session says about how the user signed in. Factor ids are not secrets; no
 * code, token or secret is carried.
 */
export type Assurance = {
  aal: "aal1" | "aal2";
  /** The newest TOTP proof in the session's amr, in seconds since the epoch; null without one. */
  freshTotpAt: number | null;
  /** The session came from an email link, such as a password reset (its amr carries recoveryAmrMethod). */
  recovery: boolean;
  /** The account's verified TOTP factors, in the order the Auth server lists them. */
  totpFactorIds: readonly string[];
};

export type AccessArea = "employee" | "hr";

export type AccessDecision =
  | "allow"
  | "unauthenticated"
  | "no-membership"
  | "disabled"
  | "second-factor"
  | "forbidden"
  | "unavailable";

export const loginPath = "/login";
export const twoFactorPath = "/auth/two-factor";
/** Where an HR member with no authenticator sets one up, with a setup code from an operator. */
export const enrolPath = "/auth/enrol";

/**
 * The amr method the Auth server records for a session opened from a password-reset link. Auth's
 * server-side token verify records "otp" for every email link (recovery, invite, email change), so
 * it marks a recovery session only together with the state challenge of an HR member, and only
 * lets that member return to the password form after the TOTP challenge. An HR member enrolling
 * again after an authenticator reset is the one other case: passwordChangeGate in two-factor.ts
 * allows the form in the enrol state only for a session from a reset link, once, before the
 * password expiry the reset recorded. Pinned against a real recovery link and a password sign-in
 * by tests/integration/password-reset.test.ts and two-factor.test.ts.
 */
export const recoveryAmrMethod = "otp";
export const accessDeniedPath = "/access-denied";
export const unavailablePath = "/unavailable";

/** Matches minimum_password_length in supabase/config.toml. */
export const minimumPasswordLength = 12;

const protectedPrefixes = [
  "/chat",
  "/forms",
  "/requests",
  "/approvals",
  "/questions",
  "/policies",
  "/faq",
  "/notifications",
  "/admin",
  "/api",
];
const memberRoles: readonly string[] = ["employee", "manager", "hr"];

/**
 * Active employees, managers and HR members can use the employee portal; only HR members can use
 * the HR console. Anything inconsistent (a refusal next to a membership, a membership without its
 * capabilities, an unknown role) is refused, never allowed.
 */
export function decideAccess(viewer: Viewer | null, area: AccessArea): AccessDecision {
  if (!viewer) return "unauthenticated";
  if (viewer.refusal) return viewer.refusal;
  const membership = viewer.membership;
  if (!membership || !memberRoles.includes(membership.role)) return "no-membership";
  if (membership.status !== "active") return "disabled";
  if (area === "hr" && membership.role !== "hr") return "forbidden";
  // A membership without resolved capabilities is inconsistent: refused.
  if (!viewer.capabilities) return "no-membership";
  return "allow";
}

/**
 * Fails the build when a switch over AccessDecision leaves a value out, and refuses at runtime, so
 * a decision added later can never fall through to allow.
 */
export function unhandledDecision(decision: never): never {
  throw new Error(`Unhandled access decision: ${String(decision)}`);
}

export type SecondFactorState = "challenge" | "enrol" | "reset-needed";

/**
 * Where a member whose second factor is not in order goes: the challenge when they hold a trusted
 * factor, the setup page when they hold none, /access-denied otherwise (reset-needed recovers only
 * through an operator). `returnTo` is checked again by the challenge (safeReturnTo); setting up an
 * authenticator never returns anywhere, since HR pages stay shut until an operator confirms it.
 */
export function secondFactorPath(state: string | undefined, returnTo?: string | null): string {
  if (state === "enrol") return enrolPath;
  if (state !== "challenge") return accessDeniedPath;
  return returnTo ? `${twoFactorPath}?${new URLSearchParams({ returnTo })}` : twoFactorPath;
}

export function homePathFor(role: MemberRole): string {
  return role === "hr" ? "/admin/inbox" : "/chat";
}

/** Paths that require a session. Pages and API routes also check access themselves. */
export function isProtectedPath(pathname: string): boolean {
  return protectedPrefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
