"use client";

import { useActionState } from "react";

import type { WithdrawResult } from "./types";
import styles from "./forms.module.css";

type Action = (previous: WithdrawResult | null, form: FormData) => Promise<WithdrawResult>;

export const withdrawWords: Record<WithdrawResult["kind"], string> = {
  changed:
    "This request changed after you opened it, so it wasn't withdrawn. The page now shows where it is; withdraw it again if you still want to.",
  already_decided:
    "This request was decided before your withdrawal reached it, so it wasn't withdrawn. The page now shows how it ended.",
  not_found: "This request can't be found.",
  rate_limited: "You've reached today's limit for changes like this. Try again tomorrow.",
  busy: "Many changes are being made at once. Try again in a moment.",
  unavailable: "The request couldn't be withdrawn just now. Try again in a moment.",
  forbidden: "This page was opened from another site. Reload it and try again.",
};

/**
 * Withdraws the member's own request while it waits, after they confirm. A withdrawn request
 * can't be reopened: to change one, the member withdraws it and submits the form again. It takes
 * no note. The page keeps this mounted once the request has ended, with `open` false, so an
 * explanation survives the page being read again.
 */
export function WithdrawRequest({
  requestId,
  version,
  open,
  action,
}: {
  requestId: string;
  version: number;
  open: boolean;
  action: Action;
}) {
  const [result, run, pending] = useActionState(action, null);
  if (!open && !result) return null;
  return (
    <section aria-labelledby="withdraw" className={styles.form}>
      <h2 id="withdraw">Withdraw</h2>
      {result ? (
        <p role="alert" className={styles.message}>
          {withdrawWords[result.kind]}
        </p>
      ) : null}
      {open ? (
        <details>
          <summary>Withdraw this request</summary>
          <form action={run} className={styles.form}>
            <input type="hidden" name="requestId" value={requestId} />
            <input type="hidden" name="version" value={String(version)} />
            <p className={styles.meta}>
              Withdrawing ends this request, and it can&apos;t be reopened. To change it, withdraw
              it and submit the form again.
            </p>
            <div className={styles.actions}>
              <button type="submit" disabled={pending}>
                Yes, withdraw it
              </button>
            </div>
          </form>
        </details>
      ) : null}
    </section>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
