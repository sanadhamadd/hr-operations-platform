import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { AuthPage } from "@/components/auth/auth-page";
import { SignOutButton } from "@/components/auth/sign-out-button";
import {
  decideAccess,
  enrolPath,
  loginPath,
  twoFactorPath,
  unavailablePath,
  unhandledDecision,
  type AccessDecision,
} from "@/lib/auth/access";
import { getViewer } from "@/lib/auth/session";
import { employeePortal } from "@/lib/navigation";

import { loginMessages, secondFactorMessages } from "../login/messages";

export const metadata: Metadata = { title: "Access denied" };

/**
 * The refusal in the sign-in page's words; the reason only changes the wording, as does waiting on
 * an operator to confirm a new authenticator, which grants nothing.
 */
function messageFor(decision: AccessDecision, reason?: string, awaiting?: boolean): string {
  switch (decision) {
    case "unauthenticated":
      return redirect(loginPath);
    case "unavailable":
      return redirect(unavailablePath);
    case "disabled":
      return reason === "left" ? loginMessages.left : loginMessages.disabled;
    case "no-membership":
      return loginMessages["no-membership"];
    case "second-factor":
      if (reason === "reset-needed" && awaiting) return secondFactorMessages.awaiting;
      return (
        secondFactorMessages[reason as keyof typeof secondFactorMessages] ??
        secondFactorMessages.challenge
      );
    case "allow":
    case "forbidden":
      return "Your account does not have access to that page.";
    default:
      return unhandledDecision(decision);
  }
}

export default async function AccessDeniedPage() {
  // The reason is worked out from the current membership rather than taken from the URL.
  const viewer = await getViewer();
  const decision = decideAccess(viewer, "employee");
  const message = messageFor(decision, viewer?.reason, viewer?.awaitingConfirmation === true);

  return (
    <AuthPage title="Access denied" intro={message}>
      {decision === "allow" ? (
        <Link href={employeePortal.homeHref}>Go to the {employeePortal.label.toLowerCase()}</Link>
      ) : null}
      {decision === "second-factor" && viewer?.reason === "challenge" ? (
        <Link href={twoFactorPath}>Enter the code</Link>
      ) : null}
      {decision === "second-factor" && viewer?.reason === "enrol" ? (
        // A plain link, not next/link: the setup page's security policy allows its QR code as a
        // data: image, and an in-app navigation would keep this page's policy, which doesn't.
        <a href={enrolPath}>Set up your authenticator</a>
      ) : null}
      <SignOutButton />
    </AuthPage>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
