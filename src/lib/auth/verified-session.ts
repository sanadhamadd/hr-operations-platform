import "server-only";

import type { JwtPayload, User } from "@supabase/supabase-js";

/*
 * The identity the Auth server verified for one request, and the only input that resolves a user's
 * capabilities. session.ts alone builds it, from the user getUser() returned and the claims
 * getClaims() returned on the same client; a scan in verified-session.test.ts keeps it so. Nothing
 * a request sends can make one, and resolveCapabilities refuses any object this module did not
 * issue. The assurance fields are carried now so that two-factor sign-in changes the policy that
 * reads them, not the plumbing that builds them.
 */

export interface VerifiedSession {
  readonly authUserId: string;
  readonly email: string;
  /** The session's authenticator assurance level; "aal1" when the claims carry none. */
  readonly aal: "aal1" | "aal2";
  /** The ids of the account's verified authenticator factors. */
  readonly verifiedFactorIds: readonly string[];
  /** When the access token was issued, in seconds since the epoch. */
  readonly issuedAt: number;
  /** The Auth server's id for this session. */
  readonly sessionId: string;
  /** How the session was authenticated, as the claims list it. */
  readonly amr: readonly { readonly method: string; readonly timestamp?: number }[];
}

// One registry per process, not per module copy, as for the capabilities registry in policy.ts:
// Next.js may bundle this module into several layers, and a session built in one must pass the
// check in another (Hunter T5a L4). The property is non-writable and non-configurable, only a real
// WeakSet is accepted, and the WeakSet methods are captured at load.
const weakSetHas = WeakSet.prototype.has;
const weakSetAdd = WeakSet.prototype.add;
const registryKey = Symbol.for("hr-operations-platform.verified-sessions");

/** Throws unless an existing registry property is locked and holds a real WeakSet. Exported for tests. */
export function assertSessionRegistryDescriptor(descriptor: PropertyDescriptor): void {
  if (descriptor.writable || descriptor.configurable || "get" in descriptor) {
    throw new Error("The session registry is not locked; refusing to start.");
  }
  try {
    weakSetHas.call(descriptor.value, {});
  } catch {
    throw new Error("The session registry is not a WeakSet; refusing to start.");
  }
}

function openRegistry(): WeakSet<object> {
  const existing = Object.getOwnPropertyDescriptor(globalThis, registryKey);
  if (existing) {
    assertSessionRegistryDescriptor(existing);
    return existing.value as WeakSet<object>;
  }
  const created = new WeakSet<object>();
  Object.defineProperty(globalThis, registryKey, {
    value: created,
    writable: false,
    configurable: false,
    enumerable: false,
  });
  return created;
}

const issued = openRegistry();

function issue(fields: VerifiedSession): VerifiedSession {
  const session = Object.freeze({
    ...fields,
    verifiedFactorIds: Object.freeze([...fields.verifiedFactorIds]),
    amr: Object.freeze(fields.amr.map((entry) => Object.freeze({ ...entry }))),
  });
  weakSetAdd.call(issued, session);
  return session;
}

/** Throws unless `session` was issued by this module, whatever its static type claims. */
export function assertVerifiedSession(session: unknown): asserts session is VerifiedSession {
  if (typeof session !== "object" || session === null || !weakSetHas.call(issued, session)) {
    throw new TypeError("A verified session is required.");
  }
}

function amrOf(claims: JwtPayload): VerifiedSession["amr"] {
  return (claims.amr ?? []).map((entry) =>
    typeof entry === "string"
      ? { method: entry }
      : { method: entry.method, timestamp: entry.timestamp },
  );
}

/**
 * Builds the verified session from what the Auth server returned for one client: the user from
 * getUser() and the claims from getClaims(). Refuses when they name different accounts. Only
 * session.ts may call it.
 */
export function createVerifiedSession({
  user,
  claims,
}: {
  user: User;
  claims: JwtPayload;
}): VerifiedSession {
  if (typeof user?.id !== "string" || claims?.sub !== user.id) {
    throw new Error("The session's claims do not belong to the verified user.");
  }
  return issue({
    authUserId: user.id,
    email: user.email ?? "",
    aal: claims.aal === "aal2" ? "aal2" : "aal1",
    verifiedFactorIds: (user.factors ?? [])
      .filter((factor) => factor.status === "verified")
      .map((factor) => factor.id),
    issuedAt: Number(claims.iat),
    sessionId: String(claims.session_id),
    amr: amrOf(claims),
  });
}

/**
 * A verified session for tests, which have no Auth server to ask. It refuses to run outside the
 * test runner, and inside a Next.js server (which sets NEXT_RUNTIME), so the application can never
 * use it; a scan allows it in test files only.
 */
export function createVerifiedSessionForTests(
  fields: Partial<VerifiedSession> & { authUserId: string },
): VerifiedSession {
  if (process.env.NODE_ENV !== "test" || process.env.NEXT_RUNTIME) {
    throw new Error("Test sessions are available only under the test runner.");
  }
  return issue({
    email: "",
    aal: "aal1",
    verifiedFactorIds: [],
    issuedAt: Math.floor(Date.now() / 1000),
    sessionId: "00000000-0000-4000-8000-000000000000",
    amr: [{ method: "password" }],
    ...fields,
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
