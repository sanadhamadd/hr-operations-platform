import { cookies } from "next/headers";
import type { NextRequest } from "next/server";

import {
  decideAccess,
  homePathFor,
  loginPath,
  secondFactorPath,
  unhandledDecision,
} from "@/lib/auth/access";
import { forbiddenRequest, seeOther } from "@/lib/auth/http";
import { safeRedirectPath, safeReturnTo } from "@/lib/auth/redirect";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { viewerAfterSignIn } from "@/lib/auth/session";
import { createClient } from "@/lib/supabase/server";

function backToLogin(error: string, next: string | null) {
  const params = new URLSearchParams({ error });
  if (next) params.set("next", next);
  return seeOther(`${loginPath}?${params}`);
}

/** Supabase's session cookies, including the chunks a large session is split into. */
const sessionCookie = /^sb-.+-auth-token(?:\.\d+)?$/;

/**
 * Ends the session a refused sign-in just created. The sign-out is local, so the account's other
 * sessions are untouched, and the cookies are cleared on the response directly as well: a sign-out
 * that fails on the Auth server leaves them in place (Hunter T6b2c 1).
 */
async function endRefusedSession(supabase: Awaited<ReturnType<typeof createClient>>) {
  try {
    await supabase.auth.signOut({ scope: "local" });
  } catch {
    // The cookies are cleared below either way.
  }
  const store = await cookies();
  for (const { name } of store.getAll()) {
    if (sessionCookie.test(name)) store.delete(name);
  }
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return forbiddenRequest();
  }

  const form = await request.formData();
  const email = String(form.get("email") ?? "").trim();
  const password = String(form.get("password") ?? "");
  const next = safeRedirectPath(form.get("next"), null);

  if (!email || !password) return backToLogin("missing", next);

  const supabase = await createClient();
  const { error: signInError } = await supabase.auth.signInWithPassword({ email, password });
  if (signInError) {
    // The same message for unknown accounts and wrong passwords, so accounts cannot be discovered.
    return backToLogin(signInError.code === "user_banned" ? "disabled" : "invalid", next);
  }

  // The same session check as every page, on the client that has just signed in.
  const viewer = await viewerAfterSignIn(supabase);
  const decision = decideAccess(viewer, "employee");
  switch (decision) {
    case "allow":
      return seeOther(safeReturnTo(next, homePathFor(viewer!.membership!.role)));
    case "second-factor": {
      // An HR member still owes the second factor. The session is kept, so the challenge needs no
      // second sign-in; it checks the return target again (safeReturnTo).
      const home = homePathFor("hr");
      const returnTo = next ? safeReturnTo(next, home) : null;
      return seeOther(secondFactorPath(viewer?.reason, returnTo === home ? null : returnTo));
    }
    case "unauthenticated":
    case "unavailable":
    case "no-membership":
    case "disabled":
    case "forbidden":
      await endRefusedSession(supabase);
      return backToLogin(
        decision === "unauthenticated"
          ? "unavailable"
          : decision === "disabled" && viewer?.reason === "left"
            ? "left"
            : decision,
        null,
      );
    default:
      return unhandledDecision(decision);
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
