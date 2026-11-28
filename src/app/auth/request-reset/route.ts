import type { NextRequest } from "next/server";

import { forbiddenRequest, seeOther } from "@/lib/auth/http";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { createClient } from "@/lib/supabase/server";

import { allowResetRequest, clientKey } from "./rate-limit";

/**
 * Every outcome takes at least this long, so the response time does not reveal whether an
 * account exists, is disabled, or was rate limited.
 */
const minimumResponseMs = 1_000;

const sent = "/auth/forgot-password?sent=1";

async function padTo(startedAt: number): Promise<void> {
  const elapsed = Date.now() - startedAt;
  if (elapsed > minimumResponseMs) {
    console.warn(`Password reset request took ${elapsed} ms, above the padded minimum.`);
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, minimumResponseMs - elapsed));
}

/**
 * Starts a password reset. The response is the same for every address: known, unknown, disabled,
 * rate limited or failing at the Auth server.
 */
export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  if (!isSameOriginRequest(request)) {
    return forbiddenRequest();
  }

  const form = await request.formData();
  const email = String(form.get("email") ?? "")
    .trim()
    .toLowerCase();
  if (!email) return seeOther("/auth/forgot-password?error=missing");

  if (allowResetRequest(email, clientKey(request.headers))) {
    const supabase = await createClient();
    const { error } = await supabase.auth.resetPasswordForEmail(email);
    if (error) {
      // Logged without the address; the visitor sees the same response as on success.
      console.warn(`Password reset request failed at the Auth server: ${error.code ?? "unknown"}.`);
    }
  }

  await padTo(startedAt);
  return seeOther(sent);
}
