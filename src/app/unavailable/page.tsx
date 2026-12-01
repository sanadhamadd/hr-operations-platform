import type { Metadata } from "next";

import { AuthPage } from "@/components/auth/auth-page";
import { SignOutButton } from "@/components/auth/sign-out-button";

export const metadata: Metadata = { title: "Temporarily unavailable" };

/**
 * Where a page sends the user when their access could not be checked (the database or the Auth
 * server unreachable). It reads nothing and shows no data, so it renders during the outage too.
 */
export default function UnavailablePage() {
  return (
    <AuthPage
      title="Temporarily unavailable"
      intro="Your access could not be checked just now. Try again in a few minutes."
    >
      <SignOutButton />
    </AuthPage>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
