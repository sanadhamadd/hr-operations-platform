import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { AuthPage } from "@/components/auth/auth-page";
import styles from "@/components/auth/auth.module.css";
import { SignOutButton } from "@/components/auth/sign-out-button";
import { getViewer } from "@/lib/auth/session";
import { challengeGate, limitedMessage, wrongCodeMessage } from "@/lib/auth/two-factor";

export const metadata: Metadata = { title: "Confirm it is you" };

const errorMessages: Record<string, string> = {
  code: wrongCodeMessage,
  limited: limitedMessage,
};

const firstValue = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;

/**
 * The second-factor challenge. The code field is always empty: nothing a member typed is ever
 * sent back (B's T10a2 note 5). The POST goes to ./verify, which checks the same gate again.
 */
type TwoFactorPageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function TwoFactorPage({ searchParams }: TwoFactorPageProps) {
  const params = await searchParams;
  const fresh = firstValue(params.reason) === "fresh";
  const gate = challengeGate(await getViewer(), { returnTo: firstValue(params.returnTo), fresh });
  if (gate.kind === "redirect") redirect(gate.to);

  const error = firstValue(params.error);
  const message = error ? errorMessages[error] : undefined;

  return (
    <AuthPage title="Confirm it is you" intro="Enter the 6-digit code from your authenticator app.">
      {message ? (
        <p className={styles.error} role="alert">
          {message}
        </p>
      ) : null}
      <form className={styles.form} action="/auth/two-factor/verify" method="post">
        <input type="hidden" name="returnTo" value={gate.returnTo} />
        {fresh ? <input type="hidden" name="reason" value="fresh" /> : null}
        <label className={styles.field}>
          Code
          <input
            className={styles.input}
            name="code"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            required
          />
        </label>
        <button className={styles.button} type="submit">
          Continue
        </button>
      </form>
      <SignOutButton />
    </AuthPage>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
