"use server";

import { redirect } from "next/navigation";

import { loginPath, unavailablePath } from "@/lib/auth/access";
import {
  startEnrolment,
  verifyEnrolment,
  type EnrolmentSteps,
  type StartResult,
  type VerifyResult,
} from "@/lib/auth/enrolment";
import { sameOriginAction } from "@/lib/auth/request-origin";
import { enrolmentContext, type EnrolmentContext } from "@/lib/auth/session";
import {
  checkEnrolmentCode,
  currentEnrolmentUse,
  recordEnrolmentUse,
  recordFactorEnrolled,
} from "@/lib/data/access/enrolment";
import { createClient } from "@/lib/supabase/server";

type Outcome = { kind: string; to?: string };

/**
 * The steps for this request, from a context read fresh for it (never React-cached), so each action
 * works out its gate again; an outcome instead when no session could be verified.
 */
async function stepsFor({ session, viewer }: EnrolmentContext): Promise<EnrolmentSteps | Outcome> {
  if (!session) return { kind: "redirect", to: viewer ? unavailablePath : loginPath };
  const client = await createClient();
  return {
    session,
    viewer,
    mfa: client.auth.mfa,
    signOutLocally: async () => {
      await client.auth.signOut({ scope: "local" });
    },
    checkEnrolmentCode,
    recordEnrolmentUse,
    currentEnrolmentUse,
    recordFactorEnrolled,
  };
}

/** Follows a redirect outcome; anything else is the form's state. */
function answer<T extends Outcome>(outcome: T): T {
  if (outcome.kind === "redirect" && outcome.to) redirect(outcome.to);
  return outcome;
}

/**
 * Starts setup with an operator's code. The QR code and secret exist only in this answer. The
 * previous state is never read, and no argument is logged.
 */
export async function startEnrolmentAction(
  _previous: StartResult | Outcome | null,
  form: FormData,
): Promise<StartResult | Outcome> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  const context = await enrolmentContext();
  const steps = await stepsFor(context);
  if (!("mfa" in steps)) return answer(steps);
  return answer(await startEnrolment(steps, String(form.get("code") ?? "")));
}

/**
 * Verifies the code from the app, for the factor the member's use record names alone. Only the
 * form's code is read; the previous state never is.
 */
export async function verifyEnrolmentAction(
  _previous: VerifyResult | Outcome | null,
  form: FormData,
): Promise<VerifyResult | Outcome> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  const context = await enrolmentContext();
  const steps = await stepsFor(context);
  if (!("mfa" in steps)) return answer(steps);
  return answer(await verifyEnrolment(steps, String(form.get("code") ?? "")));
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
