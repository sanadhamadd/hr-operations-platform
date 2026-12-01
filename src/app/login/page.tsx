import type { Metadata } from "next";
import Link from "next/link";

import { AuthPage } from "@/components/auth/auth-page";
import styles from "@/components/auth/auth.module.css";
import { safeRedirectPath } from "@/lib/auth/redirect";

import { loginMessages } from "./messages";

export const metadata: Metadata = { title: "Sign in" };

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  const params = await searchParams;
  const next = safeRedirectPath(firstValue(params.next), null);
  const error = loginMessages[firstValue(params.error) ?? ""];
  const signedOut = firstValue(params.signed_out) === "1";
  const passwordChanged = firstValue(params.notice) === "password-changed";

  return (
    <AuthPage title="Sign in" intro="Use the account your HR team created for you.">
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      {signedOut && !error ? (
        <p className={styles.status} role="status">
          You have signed out.
        </p>
      ) : null}
      {passwordChanged && !error ? (
        <p className={styles.status} role="status">
          Your password has been changed and every session has been signed out. Sign in with the new
          password.
        </p>
      ) : null}

      <form className={styles.form} action="/auth/login" method="post">
        {next ? <input type="hidden" name="next" value={next} /> : null}
        <label className={styles.field}>
          Email address
          <input
            className={styles.input}
            name="email"
            type="email"
            autoComplete="username"
            required
          />
        </label>
        <label className={styles.field}>
          Password
          <input
            className={styles.input}
            name="password"
            type="password"
            autoComplete="current-password"
            required
          />
        </label>
        <button className={styles.button} type="submit">
          Sign in
        </button>
      </form>

      <p>
        <Link href="/auth/forgot-password">Forgot your password?</Link>
      </p>
    </AuthPage>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
