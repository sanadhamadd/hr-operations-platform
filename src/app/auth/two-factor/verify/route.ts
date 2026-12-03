import { isAuthApiError } from "@supabase/supabase-js";
import type { NextRequest } from "next/server";

import { loginPath, twoFactorPath, unavailablePath } from "@/lib/auth/access";
import { challengeFailures } from "@/lib/auth/challenge-limit";
import { forbiddenRequest, seeOther } from "@/lib/auth/http";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { getViewer } from "@/lib/auth/session";
import { challengeGate, lockedCode } from "@/lib/auth/two-factor";
import { createClient } from "@/lib/supabase/server";

const codePattern = /^[0-9]{6}$/;

/** The Auth error codes that mean the code itself was wrong, expired or already used. */
const wrongCode = new Set(["mfa_verification_failed", "mfa_challenge_expired"]);

/**
 * Verifies a code from the challenge page. The gate is worked out again from the verified session
 * before Auth is called, the factor is the one the gate chose, and the code is never logged,
 * echoed or put in a URL. Only Auth's answer that the code was wrong counts as a failure; an
 * outage counts nothing and fails closed to /unavailable (L3).
 */
export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return forbiddenRequest();
  }

  const form = await request.formData();
  const fresh = form.get("reason") === "fresh";
  const returnTo = form.get("returnTo");
  const gate = challengeGate(await getViewer(), { returnTo, fresh });
  if (gate.kind === "redirect") return seeOther(gate.to);

  // Back to the page with the same checked target; the code is not carried.
  const retry = (error: string) =>
    seeOther(
      `${twoFactorPath}?${new URLSearchParams({
        returnTo: gate.returnTo,
        ...(fresh ? { reason: "fresh" } : {}),
        error,
      })}`,
    );

  if (!challengeFailures.allows(gate.accountId)) return retry("limited");

  const code = String(form.get("code") ?? "").trim();
  if (!codePattern.test(code)) return retry("code");

  let error: unknown;
  let supabase: Awaited<ReturnType<typeof createClient>> | null = null;
  try {
    supabase = await createClient();
    ({ error } = await supabase.auth.mfa.challengeAndVerify({ factorId: gate.factorId, code }));
  } catch (thrown) {
    error = thrown;
  }
  if (!error) return seeOther(gate.returnTo);

  if (isAuthApiError(error) && error.code && wrongCode.has(error.code)) {
    challengeFailures.recordFailure(gate.accountId);
    return retry("code");
  }
  // The hook locked the factor and Auth has ended every session: drop this browser's cookies too,
  // and say why at sign-in. Nothing is recorded here; the database holds the count.
  if (isAuthApiError(error) && error.status === 403 && error.code === lockedCode) {
    await supabase?.auth.signOut({ scope: "local" }).catch(() => undefined);
    return seeOther(`${loginPath}?error=second-factor-locked`);
  }
  // A request limit on challenge and verify: the member is told to wait, nothing is recorded.
  if (isAuthApiError(error) && error.status === 429) return retry("limited");
  console.error(`Second-factor verify failed: ${error instanceof Error ? error.name : "unknown"}`);
  return seeOther(unavailablePath);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
