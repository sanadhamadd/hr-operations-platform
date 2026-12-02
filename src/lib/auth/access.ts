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
  /** The finer reason behind a refusal, such as "left", for wording messages only. */
  reason?: string;
  /** The resolved capabilities, opaque here; access is allowed only when they are present. */
  capabilities?: object;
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
export const accessDeniedPath = "/access-denied";
export const unavailablePath = "/unavailable";

/** Matches minimum_password_length in supabase/config.toml. */
export const minimumPasswordLength = 12;

const protectedPrefixes = ["/chat", "/forms", "/requests", "/admin", "/api"];
const memberRoles: readonly string[] = ["employee", "manager", "hr"];

/**
 * Active employees, managers and HR members can use the employee portal; only HR members can use
 * the HR console. Anything inconsistent (a refusal next to a membership, a membership without its
 * capabilities, an unknown role) is refused, never allowed (Hunter T6b2c 6).
 */
export function decideAccess(viewer: Viewer | null, area: AccessArea): AccessDecision {
  if (!viewer) return "unauthenticated";
  if (viewer.refusal) return viewer.refusal;
  const membership = viewer.membership;
  if (!membership || !memberRoles.includes(membership.role)) return "no-membership";
  if (membership.status !== "active") return "disabled";
  if (area === "hr" && membership.role !== "hr") return "forbidden";
  // A membership without resolved capabilities is inconsistent: refused (Hunter T6b2c item 6).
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
