import { loginPath } from "@/lib/auth/access";
import { seeOther } from "@/lib/auth/http";
import type { createClient } from "@/lib/supabase/server";

type ServerClient = Awaited<ReturnType<typeof createClient>>;

export const signOutFailedPath = "/auth/set-password?error=signout";

/**
 * Ends every session of the signed-in account. Success is claimed only when the Auth server
 * confirms it; otherwise the user is told and can try again from the password page.
 */
export async function signOutEverywhere(supabase: ServerClient) {
  const { error } = await supabase.auth.signOut({ scope: "global" });
  if (error) {
    // No address or token in the log line.
    console.error(`Signing out every session failed: ${error.code ?? error.status ?? "unknown"}.`);
    return seeOther(signOutFailedPath);
  }
  return seeOther(`${loginPath}?notice=password-changed`);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
