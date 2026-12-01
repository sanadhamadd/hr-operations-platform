import "server-only";

import type { JwtPayload, SupabaseClient } from "@supabase/supabase-js";

import { isNoSession } from "./auth-errors";

/*
 * The identity the Auth server verified for one request, and the only input that resolves a user's
 * capabilities. session.ts alone builds it, from the user getUser() returned and the claims
 * getClaims() returned on the same client; a scan in verified-session.test.ts keeps it so. Nothing
 * a request sends can make one, and resolveCapabilities refuses any object this module did not
 * issue. The assurance fields are carried now so that two-factor sign-in changes the policy that
 * reads them, not the plumbing that builds them.
 */

export interface VerifiedFactor {
  readonly id: string;
  /** The factor type as the Auth server reports it: "totp", "phone", "webauthn"... */
  readonly type: string;
}

export interface VerifiedSession {
  readonly authUserId: string;
  readonly email: string;
  /** The session's authenticator assurance level; "aal1" when the claims carry none. */
  readonly aal: "aal1" | "aal2";
  /**
   * Every verified factor of the account, of any type. HR access requires each one to be a trusted
   * TOTP factor, so a factor of another type is never invisible to the rule (Hunter T10 v2 item 1).
   */
  readonly verifiedFactors: readonly VerifiedFactor[];
  /** The ids of the verified TOTP factors, derived from verifiedFactors; the challenge uses these. */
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

/** What a session is built from; the TOTP factor ids are derived, never given. */
type SessionFields = Omit<VerifiedSession, "verifiedFactorIds">;

function issue(fields: SessionFields): VerifiedSession {
  const verifiedFactors = Object.freeze(
    fields.verifiedFactors.map((factor) => Object.freeze({ id: factor.id, type: factor.type })),
  );
  const session = Object.freeze({
    ...fields,
    verifiedFactors,
    verifiedFactorIds: Object.freeze(
      verifiedFactors.filter((factor) => factor.type === "totp").map((factor) => factor.id),
    ),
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

/** The part of a Supabase server client the session is verified with. */
export type AuthClient = Pick<SupabaseClient, "auth">;

/**
 * Asks the Auth server who the client's session belongs to: the user from getUser() and the
 * claims from getClaims(), both on this client, so no caller can supply the values a session is
 * built from (Hunter T6b2 M1). Returns null when there is no signed-in user. Refuses claims that
 * name another account, or that lack a positive issue time or a session id. Only session.ts may
 * call it; a scan keeps it so.
 */
export async function verifySession(client: AuthClient): Promise<VerifiedSession | null> {
  const {
    data: { user },
    error: userError,
  } = await client.auth.getUser();
  if (userError) {
    // Only a genuine no-session means signed out; an outage becomes "unavailable".
    if (isNoSession(userError)) return null;
    throw new Error("The Auth server could not verify the session.");
  }
  if (!user) return null;

  const { data, error } = await client.auth.getClaims();
  const claims: JwtPayload | undefined = data?.claims;
  if (error || !claims || typeof user.id !== "string" || claims.sub !== user.id) {
    throw new Error("The session's claims do not belong to the verified user.");
  }
  const issuedAt = Number(claims.iat);
  if (!Number.isFinite(issuedAt) || issuedAt <= 0) {
    throw new Error("The session's claims have no valid issue time.");
  }
  if (typeof claims.session_id !== "string" || claims.session_id === "") {
    throw new Error("The session's claims have no session id.");
  }
  return issue({
    authUserId: user.id,
    email: user.email ?? "",
    aal: claims.aal === "aal2" ? "aal2" : "aal1",
    verifiedFactors: (user.factors ?? [])
      .filter((factor) => factor.status === "verified")
      .map((factor) => ({ id: factor.id, type: String(factor.factor_type) })),
    issuedAt,
    sessionId: claims.session_id,
    amr: amrOf(claims),
  });
}

/**
 * A verified session for tests, which have no Auth server to ask. It refuses to run outside the
 * test runner (NODE_ENV test and VITEST set), and inside a Next.js server (which sets NEXT_RUNTIME), so the application can never
 * use it; a scan allows it in test files only.
 */
export function createVerifiedSessionForTests(
  fields: Partial<SessionFields> & { authUserId: string },
): VerifiedSession {
  if (process.env.NODE_ENV !== "test" || !process.env.VITEST || process.env.NEXT_RUNTIME) {
    throw new Error("Test sessions are available only under the test runner.");
  }
  return issue({
    email: "",
    aal: "aal1",
    verifiedFactors: [],
    issuedAt: Math.floor(Date.now() / 1000),
    sessionId: "00000000-0000-4000-8000-000000000000",
    amr: [{ method: "password" }],
    ...fields,
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
