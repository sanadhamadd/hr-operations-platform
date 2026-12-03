import type { NextRequest } from "next/server";

import { accessDeniedPath, minimumPasswordLength, unavailablePath } from "@/lib/auth/access";
import { forbiddenRequest, seeOther } from "@/lib/auth/http";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { getViewer, secondFactorStatus } from "@/lib/auth/session";
import { passwordChangeGate } from "@/lib/auth/two-factor";
import { consumePasswordExpiry } from "@/lib/data/access/password-expiry";
import { createClient } from "@/lib/supabase/server";

import { signOutEverywhere } from "../sign-out-everywhere/sign-out";

/**
 * Saves a new password for the signed-in user, from an invitation, a reset link or an ordinary
 * session alike, when passwordChangeGate allows it for the session's second-factor state. Every
 * successful change then ends every session of the account, this one included, so a session
 * someone else holds does not survive it, and the user signs in again.
 */
export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return forbiddenRequest();
  }

  const viewer = await getViewer();
  const gate = passwordChangeGate(viewer, await secondFactorStatus(viewer), { submit: true });
  if (gate.kind === "redirect") return seeOther(gate.to);

  const form = await request.formData();
  const password = String(form.get("password") ?? "");
  const confirmation = String(form.get("confirmPassword") ?? "");

  const retry = (error: string) => seeOther(`/auth/set-password?error=${error}`);

  if (password.length < minimumPasswordLength) return retry("short");
  if (password !== confirmation) return retry("mismatch");

  // A reset's password expiry is used up before the password changes, and only by the request
  // whose compare-and-set matched: of two submits racing on one link, the other is refused here.
  if (gate.passwordExpiry) {
    let used = false;
    try {
      used = await consumePasswordExpiry(viewer!.userId, gate.passwordExpiry);
    } catch (thrown) {
      console.error(
        `Password expiry check failed: ${thrown instanceof Error ? thrown.name : "unknown"}`,
      );
      return seeOther(unavailablePath);
    }
    if (!used) return seeOther(accessDeniedPath);
  }

  const supabase = await createClient();
  const { error } = await supabase.auth.updateUser({ password });
  // Auth's own aal rule, should the session have changed since the check above.
  if (error?.code === "insufficient_aal") return retry("second-factor");
  if (error) return retry("rejected");

  return signOutEverywhere(supabase);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
