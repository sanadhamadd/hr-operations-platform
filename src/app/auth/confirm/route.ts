import type { NextRequest } from "next/server";

import { loginPath } from "@/lib/auth/access";
import { seeOther } from "@/lib/auth/http";
import { createClient } from "@/lib/supabase/server";

import { clearRecoveryMarker, setRecoveryMarker } from "../recovery-marker";

/**
 * Verifies the token from an invitation or password reset email and starts a session for choosing
 * a password. Both always continue to the password form: no redirect target is read from the link.
 */
export async function GET(request: NextRequest) {
  const tokenHash = request.nextUrl.searchParams.get("token_hash");
  const type = request.nextUrl.searchParams.get("type");

  if (tokenHash && (type === "invite" || type === "recovery")) {
    const supabase = await createClient();
    const { error } = await supabase.auth.verifyOtp({ type, token_hash: tokenHash });
    if (!error) {
      const response = seeOther("/auth/set-password");
      return type === "recovery" ? setRecoveryMarker(response) : clearRecoveryMarker(response);
    }
  }

  return seeOther(`${loginPath}?error=link`);
}
