import "server-only";

import { headers } from "next/headers";
import { redirect, unstable_rethrow } from "next/navigation";
import { NextResponse } from "next/server";
import { cache } from "react";

import {
  AccessDenied,
  assertCapabilities,
  DataUnavailable,
  isCapabilities,
  resolveCapabilities,
  type Capabilities,
  type PasswordExpiry,
} from "@/lib/data/internal/policy";
import { createClient } from "@/lib/supabase/server";

import {
  accessDeniedPath,
  decideAccess,
  homePathFor,
  loginPath,
  recoveryAmrMethod,
  secondFactorPath,
  unavailablePath,
  unhandledDecision,
  type AccessArea,
  type SecondFactorState,
  type Membership,
  type Assurance,
  type Refusal,
  type Viewer,
} from "./access";
import { FreshProofExpired, freshCodeNeeded } from "./fresh-code";
import { requestPathHeader, safeReturnTo } from "./redirect";
import { freshProof, freshProofSeconds } from "./two-factor";
import { verifySession, type AuthClient, type VerifiedSession } from "./verified-session";

export type { PasswordExpiry };

export type AuthorizedViewer = Viewer & { membership: Membership; capabilities: Capabilities };

/**
 * The viewer as the session builds it. passwordExpiry is present only for an HR member enrolling
 * again after a reset that expired their password: the one allowance passwordChangeGate reads.
 */
export type SessionViewer = Viewer & {
  capabilities?: Capabilities;
  passwordExpiry?: PasswordExpiry;
};

/** What the verified session says about how the user signed in (no code or secret). */
function assuranceOf(session: VerifiedSession): Assurance {
  const totpTimes = session.amr
    .filter((entry) => entry.method === "totp" && typeof entry.timestamp === "number")
    .map((entry) => entry.timestamp as number);
  return {
    aal: session.aal,
    freshTotpAt: totpTimes.length > 0 ? Math.max(...totpTimes) : null,
    recovery: session.amr.some((entry) => entry.method === recoveryAmrMethod),
    totpFactorIds: session.verifiedFactorIds,
  };
}

/** The refusal each reason resolveCapabilities gives maps to. */
const refusalFor: Record<AccessDenied["reason"], Exclude<Refusal, "unavailable">> = {
  "invalid-identity": "no-membership",
  "no-membership": "no-membership",
  "no-person": "no-membership",
  disabled: "disabled",
  left: "disabled",
};

/**
 * Reads the signed-in user and their capabilities on the given client. The Auth server verifies the
 * session (getUser and getClaims), and the membership, person and grant are read from MongoDB on
 * every request, so a change applies to the next request even while an older token is valid.
 *
 * Each request therefore makes one getClaims call as well as getUser. Without signing keys this
 * configuration verifies the claims with the Auth server too, one more round trip per request;
 * asymmetric signing keys in the hosted project make it a local check.
 *
 * Any failure to verify or read fails closed as "unavailable", never as a 500 and never as
 * allowed. Only these calls are inside the try: Next.js control flow (a redirect, a dynamic
 * rendering signal) is rethrown untouched.
 */
export async function viewerFor(
  source: AuthClient | (() => Promise<AuthClient>),
): Promise<SessionViewer | null> {
  return (await sessionAndViewer(source)).viewer;
}

/**
 * For the authenticator setup page and its actions: the verified session and the viewer resolved
 * from that same session. The session is null when signed out, or when the Auth server or the
 * records could not be read (the viewer then says "unavailable").
 */
export type EnrolmentContext =
  | { readonly session: VerifiedSession; readonly viewer: SessionViewer }
  | { readonly session: null; readonly viewer: SessionViewer | null };

/**
 * The enrolment context for this request, read fresh on every call rather than cached, so each
 * action works out its gate again from a new read. The data functions it serves take the session.
 */
export async function enrolmentContext(): Promise<EnrolmentContext> {
  return sessionAndViewer(createClient);
}

async function sessionAndViewer(
  source: AuthClient | (() => Promise<AuthClient>),
): Promise<EnrolmentContext> {
  let verified: VerifiedSession | null = null;
  let email = "";
  let userId = "";
  let assurance: Assurance | undefined;
  try {
    // Creating the client reads the request's cookies and the Supabase settings; a failure there
    // fails closed like the rest.
    const supabase = typeof source === "function" ? await source() : source;
    const session = await verifySession(supabase);
    if (!session) return { session: null, viewer: null };
    verified = session;
    ({ email, authUserId: userId } = session);
    assurance = assuranceOf(session);
    const capabilities = await resolveCapabilities(session);
    if (!isCapabilities(capabilities)) {
      // An HR member whose second factor is not in order: signed in, but with no access until it
      // is; the state words the message and, later, picks the next step.
      const viewer: SessionViewer = {
        userId,
        email,
        membership: null,
        refusal: "second-factor",
        reason: capabilities.state,
        registryEntry: capabilities.registryEntry,
        ...(capabilities.passwordExpiry ? { passwordExpiry: capabilities.passwordExpiry } : {}),
        awaitingConfirmation: capabilities.awaitingConfirmation,
        assurance,
      };
      return { session, viewer };
    }
    const viewer: SessionViewer = {
      userId,
      email,
      membership: { role: capabilities.role, status: "active" },
      refusal: null,
      capabilities,
      ...(capabilities.isHr ? { registryEntry: "trusted" as const } : {}),
      assurance,
    };
    return { session, viewer };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof AccessDenied && verified) {
      const viewer: SessionViewer = {
        userId,
        email,
        membership: null,
        refusal: refusalFor[error.reason] ?? "no-membership",
        reason: error.reason,
        assurance,
      };
      return { session: verified, viewer };
    }
    if (!(error instanceof DataUnavailable)) {
      // Unexpected: logged by kind only, with no account details or values.
      console.error(`Session check failed: ${error instanceof Error ? error.name : "unknown"}`);
    }
    return { session: null, viewer: { userId, email, membership: null, refusal: "unavailable" } };
  }
}

/** The signed-in user for this request, read once per render. */
export const getViewer = cache(async () => viewerFor(createClient));

/** Where the signed-in user stands on the second factor; see secondFactorStatus. */
export type SecondFactorStatus = {
  /** "ok" for a member with capabilities; a pending state for HR below the rule. */
  state: "ok" | SecondFactorState;
  isHr: boolean;
  /** Present for HR: what the trust registry holds for the session's factors. */
  registryEntry?: "none" | "trusted" | "reset";
  /** Present only while a reset's password expiry is recorded; see SessionViewer. */
  passwordExpiry?: PasswordExpiry;
  /** Present on a pending state: an authenticator set up with a code awaits an operator. */
  awaitingConfirmation?: boolean;
} & Assurance;

/**
 * The one source of second-factor assurance for routes outside requireAccess. It reads nothing of
 * its own: the verified session and the registry come from getViewer's read, which React caches
 * per request, never a module-level cache that could serve one request's answer to another. Null
 * without a member's session: no session, an outage, no membership or a disabled account.
 */
export async function secondFactorStatus(
  viewer?: (Viewer & { passwordExpiry?: PasswordExpiry }) | null,
): Promise<SecondFactorStatus | null> {
  const current = viewer === undefined ? await getViewer() : viewer;
  if (!current?.assurance) return null;
  if (current.refusal === "second-factor") {
    return {
      state: current.reason as SecondFactorState,
      isHr: true,
      registryEntry: current.registryEntry,
      ...(current.passwordExpiry ? { passwordExpiry: current.passwordExpiry } : {}),
      awaitingConfirmation: current.awaitingConfirmation === true,
      ...current.assurance,
    };
  }
  if (current.refusal || !current.membership || !current.capabilities) return null;
  return {
    state: "ok",
    isHr: current.membership.role === "hr",
    ...(current.registryEntry ? { registryEntry: current.registryEntry } : {}),
    ...current.assurance,
  };
}

/**
 * The viewer on the client that has just signed in, whose session is not in the request's cookies
 * yet. Used by the login route, so it runs no membership query of its own.
 */
export function viewerAfterSignIn(supabase: AuthClient) {
  return viewerFor(supabase);
}

/**
 * The page being opened, as the proxy named it, when it is one to come back to after the
 * challenge (never on a prefetch, which the proxy does not see): a path alone (a query would carry
 * a page link, so the member returns to the first page), and one safeReturnTo accepts. Null
 * otherwise, and the challenge returns home.
 */
async function pageToReturnTo(): Promise<string | null> {
  const requestHeaders = await headers();
  // A prefetch skips the proxy, so its path header was never replaced: it is not read.
  const prefetch =
    requestHeaders.has("next-router-prefetch") || requestHeaders.get("purpose") === "prefetch";
  if (prefetch) return null;
  const path = requestHeaders.get(requestPathHeader);
  if (!path || /[?#]/.test(path)) return null;
  return safeReturnTo(path, "") || null;
}

async function requireAccess(area: AccessArea): Promise<AuthorizedViewer> {
  const viewer = await getViewer();
  const decision = decideAccess(viewer, area);
  switch (decision) {
    case "allow":
      // A second check that the capabilities were resolved here, not merely present.
      assertCapabilities((viewer as AuthorizedViewer).capabilities);
      return viewer as AuthorizedViewer;
    case "unauthenticated":
      return redirect(loginPath);
    case "unavailable":
      return redirect(unavailablePath);
    case "second-factor":
      return redirect(secondFactorPath(viewer?.reason, await pageToReturnTo()));
    case "no-membership":
    case "disabled":
    case "forbidden":
      return redirect(accessDeniedPath);
    default:
      return unhandledDecision(decision);
  }
}

/** Ends rendering with a redirect unless the user may use the employee portal. */
export function requireEmployeeAccess(): Promise<AuthorizedViewer> {
  return requireAccess("employee");
}

/** Ends rendering with a redirect unless the user is an active HR member. */
export function requireHrAccess(): Promise<AuthorizedViewer> {
  return requireAccess("hr");
}

const noStore = { "Cache-Control": "private, no-store" };

function refusalResponse(error: string, status: number): { response: NextResponse } {
  return { response: NextResponse.json({ error }, { status, headers: noStore }) };
}

/** Authorizes an API request, returning either the viewer or the JSON error response to send. */
export async function authorizeApiRequest(
  area: AccessArea,
): Promise<
  { viewer: AuthorizedViewer; response?: never } | { viewer?: never; response: NextResponse }
> {
  const viewer = await getViewer();
  const decision = decideAccess(viewer, area);
  switch (decision) {
    case "allow":
      assertCapabilities((viewer as AuthorizedViewer).capabilities);
      return { viewer: viewer as AuthorizedViewer };
    case "unauthenticated":
      return refusalResponse(decision, 401);
    case "unavailable":
      return refusalResponse(decision, 503);
    case "no-membership":
    case "disabled":
    case "second-factor":
    case "forbidden":
      return refusalResponse(decision, 403);
    default:
      return unhandledDecision(decision);
  }
}

/** How recent a code must be for a change to someone's factors, role or permissions. */
export const sensitiveChangeFreshSeconds = freshProofSeconds;

declare const freshProofBrand: unique symbol;

/**
 * Proof that the acting member entered a code at `at` (seconds since the epoch). Only
 * requireHrAction makes one, when freshWithin was asked for and met, and every sensitive change in
 * the data layer requires it and checks it again with its own window, so a change is never made
 * fresh-free because its caller forgot to ask for a code.
 */
export type FreshProof = {
  readonly authUserId: string;
  readonly at: number;
  /** The page requireHrAction was asked to return to, for a new code if this one runs out. */
  readonly returnTo: string;
  readonly [freshProofBrand]: true;
};

// One registry per process, as for capabilities: Next.js may bundle this module more than once,
// and a proof made by one copy must pass the other's check. The property is locked and the WeakSet
// methods are captured at load, so a look-alike registry or a patched prototype is never used.
const proofHas = WeakSet.prototype.has;
const proofAdd = WeakSet.prototype.add;
const proofRegistryKey = Symbol.for("hr-operations-platform.fresh-proofs");

function openProofRegistry(): WeakSet<object> {
  const existing = Object.getOwnPropertyDescriptor(globalThis, proofRegistryKey);
  if (existing) {
    if (existing.writable || existing.configurable || "get" in existing) {
      throw new Error("The fresh-proof registry is not locked; refusing to start.");
    }
    try {
      proofHas.call(existing.value, {});
    } catch {
      throw new Error("The fresh-proof registry is not a WeakSet; refusing to start.");
    }
    return existing.value as WeakSet<object>;
  }
  const created = new WeakSet<object>();
  Object.defineProperty(globalThis, proofRegistryKey, { value: created });
  return created;
}

const freshProofs = openProofRegistry();

function mintFreshProof(authUserId: string, at: number, returnTo: string): FreshProof {
  const proof = Object.freeze({ authUserId, at, returnTo }) as FreshProof;
  proofAdd.call(freshProofs, proof);
  return proof;
}

/**
 * Throws TypeError unless `proof` came from requireHrAction for the same account as `caps` and
 * its code is at most `maxAgeSeconds` old; FreshProofExpired, a TypeError, when only its age is
 * wrong. A sensitive change calls this before anything else.
 */
export function assertFreshProof(
  proof: FreshProof,
  caps: Capabilities,
  maxAgeSeconds: number,
  now: number = Date.now() / 1000,
): void {
  if (typeof proof !== "object" || proof === null || !proofHas.call(freshProofs, proof)) {
    throw new TypeError("A fresh proof from requireHrAction is required.");
  }
  assertCapabilities(caps);
  if (proof.authUserId !== caps.authUserId) {
    throw new TypeError("The fresh proof belongs to another account.");
  }
  if (!(now - proof.at <= maxAgeSeconds)) throw new FreshProofExpired(proof.returnTo);
}

/**
 * The helper every HR action (a server action or a route that changes data) starts with. It
 * returns the viewer and the capabilities the data layer needs, or the JSON response to send:
 * 401 without a session, 503 when the records cannot be read, 403 { error: "second-factor" } for
 * an HR member whose second factor is not in order, and 403 { error: "forbidden" } for anyone
 * else. Capabilities come only from here, so an action that ignores a refusal has nothing to call
 * the data layer with.
 *
 * With freshWithin, the session's newest code must also be at most that many seconds old;
 * otherwise 403 { error: "reauthenticate", to } names the challenge that returns to `returnTo`.
 * Pass freshWithin for every change to someone's factors, role or permissions: terminate,
 * return, changeManager, setRole, invite, disable, enable, transferRoot, grant and revoke; and to
 * publish content every member reads, which includes every FAQ change (createFaq, editFaq,
 * restore, confirmFaq, merge and split, and answerGroup, which answers a question group with an
 * FAQ), since an FAQ has no draft; rejectSuggestion, which the employee who suggested reads; and
 * for HR's request changes
 * (decideHrStep, skipManagerStep and closeRequest). When it is met, the result carries a
 * FreshProof, which the data layer's sensitive changes require and check against their own
 * windows. A scan
 * (action-scan.test.ts) checks every exported server action: one whose name starts with one of
 * those, with or without an Action suffix and in any case, or that calls a sensitive change, must
 * call this with freshWithin; any other must be listed there as a plain action.
 */
export async function requireHrAction({
  freshWithin,
  returnTo = homePathFor("hr"),
  now = Date.now() / 1000,
}: { freshWithin?: number; returnTo?: string; now?: number } = {}): Promise<
  | {
      viewer: AuthorizedViewer;
      capabilities: Capabilities;
      proof?: FreshProof;
      response?: never;
    }
  | { viewer?: never; capabilities?: never; proof?: never; response: NextResponse }
> {
  const viewer = await getViewer();
  const decision = decideAccess(viewer, "hr");
  switch (decision) {
    case "allow": {
      const authorized = viewer as AuthorizedViewer;
      assertCapabilities(authorized.capabilities);
      if (freshWithin === undefined) {
        return { viewer: authorized, capabilities: authorized.capabilities };
      }
      const at = authorized.assurance?.freshTotpAt;
      if (!freshProof(authorized.assurance, freshWithin, now) || typeof at !== "number") {
        return { response: freshCodeNeeded(returnTo) };
      }
      return {
        viewer: authorized,
        capabilities: authorized.capabilities,
        proof: mintFreshProof(authorized.capabilities.authUserId, at, returnTo),
      };
    }
    case "unauthenticated":
      return refusalResponse(decision, 401);
    case "unavailable":
      return refusalResponse(decision, 503);
    case "second-factor":
      return refusalResponse(decision, 403);
    case "no-membership":
    case "disabled":
    case "forbidden":
      return refusalResponse("forbidden", 403);
    default:
      return unhandledDecision(decision);
  }
}

export function jsonNoStore(body: unknown): NextResponse {
  return NextResponse.json(body, { headers: noStore });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
