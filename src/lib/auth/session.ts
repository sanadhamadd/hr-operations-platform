import "server-only";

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
} from "@/lib/data/internal/policy";
import { createClient } from "@/lib/supabase/server";

import {
  accessDeniedPath,
  decideAccess,
  loginPath,
  unavailablePath,
  unhandledDecision,
  type AccessArea,
  type Membership,
  type Refusal,
  type Viewer,
} from "./access";
import { verifySession, type AuthClient } from "./verified-session";

export type AuthorizedViewer = Viewer & { membership: Membership; capabilities: Capabilities };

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
): Promise<(Viewer & { capabilities?: Capabilities }) | null> {
  let email = "";
  let userId = "";
  try {
    // Creating the client reads the request's cookies and the Supabase settings; a failure there
    // fails closed like the rest (Hunter T6b2c L1).
    const supabase = typeof source === "function" ? await source() : source;
    const session = await verifySession(supabase);
    if (!session) return null;
    ({ email, authUserId: userId } = session);
    const capabilities = await resolveCapabilities(session);
    if (!isCapabilities(capabilities)) {
      // An HR member whose second factor is not in order: signed in, but with no access until it
      // is; the state words the message and, later, picks the next step.
      return {
        userId,
        email,
        membership: null,
        refusal: "second-factor",
        reason: capabilities.state,
      };
    }
    return {
      userId,
      email,
      membership: { role: capabilities.role, status: "active" },
      refusal: null,
      capabilities,
    };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof AccessDenied) {
      return {
        userId,
        email,
        membership: null,
        refusal: refusalFor[error.reason] ?? "no-membership",
        reason: error.reason,
      };
    }
    if (!(error instanceof DataUnavailable)) {
      // Unexpected: logged by kind only, with no account details or values.
      console.error(`Session check failed: ${error instanceof Error ? error.name : "unknown"}`);
    }
    return { userId, email, membership: null, refusal: "unavailable" };
  }
}

/** The signed-in user for this request, read once per render. */
export const getViewer = cache(async () => viewerFor(createClient));

/**
 * The viewer on the client that has just signed in, whose session is not in the request's cookies
 * yet. Used by the login route, so it runs no membership query of its own.
 */
export function viewerAfterSignIn(supabase: AuthClient) {
  return viewerFor(supabase);
}

async function requireAccess(area: AccessArea): Promise<AuthorizedViewer> {
  const viewer = await getViewer();
  const decision = decideAccess(viewer, area);
  switch (decision) {
    case "allow":
      // A second check that the capabilities were resolved here, not merely present (A's note 4).
      assertCapabilities((viewer as AuthorizedViewer).capabilities);
      return viewer as AuthorizedViewer;
    case "unauthenticated":
      return redirect(loginPath);
    case "unavailable":
      return redirect(unavailablePath);
    case "no-membership":
    case "disabled":
    case "second-factor":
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

export function jsonNoStore(body: unknown): NextResponse {
  return NextResponse.json(body, { headers: noStore });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
