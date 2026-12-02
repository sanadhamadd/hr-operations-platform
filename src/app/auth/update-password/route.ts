import type { NextRequest } from "next/server";

import { loginPath, minimumPasswordLength } from "@/lib/auth/access";
import { forbiddenRequest, seeOther } from "@/lib/auth/http";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { getViewer } from "@/lib/auth/session";
import { passwordChangeDetour } from "@/lib/auth/two-factor";
import { createClient } from "@/lib/supabase/server";

import { signOutEverywhere } from "../sign-out-everywhere/sign-out";

/**
 * Saves a new password for the signed-in user, from an invitation, a reset link or an ordinary
 * session alike. Every successful change then ends every session of the account, this one
 * included, so a session someone else holds does not survive it, and the user signs in again.
 */
export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return forbiddenRequest();
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return seeOther(loginPath);
  }

  // The same rule as the form: an HR member at aal1 proves the factor first (B's T10a2 note 1).
  const detour = passwordChangeDetour(await getViewer());
  if (detour) return seeOther(detour);

  const form = await request.formData();
  const password = String(form.get("password") ?? "");
  const confirmation = String(form.get("confirmPassword") ?? "");

  const retry = (error: string) => seeOther(`/auth/set-password?error=${error}`);

  if (password.length < minimumPasswordLength) return retry("short");
  if (password !== confirmation) return retry("mismatch");

  const { error } = await supabase.auth.updateUser({ password });
  // Auth's own aal rule, should the session have changed since the check above.
  if (error?.code === "insufficient_aal") return retry("second-factor");
  if (error) return retry("rejected");

  return signOutEverywhere(supabase);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
