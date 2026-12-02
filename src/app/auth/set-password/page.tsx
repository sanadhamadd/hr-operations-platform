import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { AuthPage } from "@/components/auth/auth-page";
import styles from "@/components/auth/auth.module.css";
import {
  decideAccess,
  loginPath,
  minimumPasswordLength,
  unavailablePath,
  unhandledDecision,
  type Viewer,
} from "@/lib/auth/access";
import { getViewer } from "@/lib/auth/session";

export const metadata: Metadata = { title: "Choose a password" };

const errorMessages: Record<string, string> = {
  short: `Use at least ${minimumPasswordLength} characters.`,
  mismatch: "The passwords do not match.",
  rejected: "That password could not be used. Choose a different one.",
};

const signOutFailed =
  "Your new password is saved, but your other sessions could not be signed out. Sign them out now before continuing.";

/**
 * Any signed-in user may choose a password, whatever their membership: an invited member sets one
 * before using the platform. Only a missing session or an outage sends them elsewhere.
 */
function signedInViewer(viewer: Viewer | null): Viewer {
  const decision = decideAccess(viewer, "employee");
  switch (decision) {
    case "unauthenticated":
      return redirect(loginPath);
    case "unavailable":
      return redirect(unavailablePath);
    case "allow":
    case "no-membership":
    case "disabled":
    case "second-factor":
    case "forbidden":
      return viewer as Viewer;
    default:
      return unhandledDecision(decision);
  }
}

export default async function SetPasswordPage({ searchParams }: PageProps<"/auth/set-password">) {
  const viewer = signedInViewer(await getViewer());

  const { error } = await searchParams;
  const message = typeof error === "string" ? errorMessages[error] : undefined;

  if (error === "signout") {
    return (
      <AuthPage title="Sign out every session" intro={`Signed in as ${viewer.email}.`}>
        <p className={styles.error} role="alert">
          {signOutFailed}
        </p>
        <form className={styles.form} action="/auth/sign-out-everywhere" method="post">
          <button className={styles.button} type="submit">
            Sign out every session
          </button>
        </form>
      </AuthPage>
    );
  }

  return (
    <AuthPage title="Choose a password" intro={`Signed in as ${viewer.email}.`}>
      {message ? (
        <p className={styles.error} role="alert">
          {message}
        </p>
      ) : null}

      <form className={styles.form} action="/auth/update-password" method="post">
        <label className={styles.field}>
          New password
          <input
            className={styles.input}
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={minimumPasswordLength}
            aria-describedby="password-hint"
            required
          />
          <span className={styles.hint} id="password-hint">
            At least {minimumPasswordLength} characters.
          </span>
        </label>
        <label className={styles.field}>
          Confirm the password
          <input
            className={styles.input}
            name="confirmPassword"
            type="password"
            autoComplete="new-password"
            minLength={minimumPasswordLength}
            required
          />
        </label>
        <button className={styles.button} type="submit">
          Save password
        </button>
      </form>
    </AuthPage>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
