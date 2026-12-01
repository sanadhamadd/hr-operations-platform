import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { AuthPage } from "@/components/auth/auth-page";
import { SignOutButton } from "@/components/auth/sign-out-button";
import {
  decideAccess,
  loginPath,
  unavailablePath,
  unhandledDecision,
  type AccessDecision,
} from "@/lib/auth/access";
import { getViewer } from "@/lib/auth/session";
import { employeePortal } from "@/lib/navigation";

export const metadata: Metadata = { title: "Access denied" };

function messageFor(decision: AccessDecision): string {
  switch (decision) {
    case "unauthenticated":
      return redirect(loginPath);
    case "unavailable":
      return redirect(unavailablePath);
    case "disabled":
      return "Your account has been disabled. Contact the HR team if you need access.";
    case "no-membership":
      return "Your account has not been given access to the platform. Contact the HR team if you need access.";
    case "allow":
    case "forbidden":
      return "Your account does not have access to that page.";
    default:
      return unhandledDecision(decision);
  }
}

export default async function AccessDeniedPage() {
  // The reason is worked out from the current membership rather than taken from the URL.
  const decision = decideAccess(await getViewer(), "employee");
  const message = messageFor(decision);

  return (
    <AuthPage title="Access denied" intro={message}>
      {decision === "allow" ? (
        <Link href={employeePortal.homeHref}>Go to the {employeePortal.label.toLowerCase()}</Link>
      ) : null}
      <SignOutButton />
    </AuthPage>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
