import type { NextRequest } from "next/server";

import { loginPath } from "@/lib/auth/access";
import { setPasswordPath } from "@/lib/auth/redirect";
import { secondFactorStatus, viewerAfterSignIn } from "@/lib/auth/session";
import { passwordChangeGate } from "@/lib/auth/two-factor";
import { forbiddenRequest, seeOther } from "@/lib/auth/http";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { createClient } from "@/lib/supabase/server";

const linkError = `${loginPath}?error=link`;
const tokenPattern = /^[0-9a-f]{20,128}$/i;

/**
 * Opens a link from an invitation or password reset email. Both always continue to the password
 * form: no redirect target is read from the link.
 *
 * A reset link does not consume its single-use token on GET. Mail scanners follow links, so the
 * GET only leads to a page whose button POSTs the token here; that POST also passes the
 * same-origin check, so another site cannot sign a visitor into an account.
 */
export async function GET(request: NextRequest) {
  const tokenHash = request.nextUrl.searchParams.get("token_hash");
  const type = request.nextUrl.searchParams.get("type");

  if (tokenHash && type === "recovery" && tokenPattern.test(tokenHash)) {
    return seeOther(`/auth/reset-password?${new URLSearchParams({ token_hash: tokenHash })}`);
  }

  if (tokenHash && type === "invite") {
    const supabase = await createClient();
    const { error } = await supabase.auth.verifyOtp({ type: "invite", token_hash: tokenHash });
    if (!error) return seeOther("/auth/set-password");
  }

  return seeOther(linkError);
}

/** Consumes a password reset token submitted from the reset page. */
export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return forbiddenRequest();
  }

  const form = await request.formData();
  const tokenHash = String(form.get("token_hash") ?? "");
  if (!tokenPattern.test(tokenHash)) return seeOther(linkError);

  const supabase = await createClient();
  const { error } = await supabase.auth.verifyOtp({ type: "recovery", token_hash: tokenHash });
  if (error) return seeOther(linkError);
  // The form's own rule, on the session the link just opened: a member holding an authenticator
  // proves a code first and comes back to the form; one who may not change it here (after a
  // reset that did not expire the password, or with untrusted factors) is refused.
  const viewer = await viewerAfterSignIn(supabase);
  const gate = passwordChangeGate(viewer, await secondFactorStatus(viewer));
  return seeOther(gate.kind === "redirect" ? gate.to : setPasswordPath);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
