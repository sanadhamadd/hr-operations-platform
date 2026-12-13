import Link from "next/link";

import type { PolicyActionResult } from "@/app/admin/policies/actions";

import styles from "./policies.module.css";

/**
 * The words a refused policy change shows. Nothing from the server is shown beyond these and the
 * service's own message for an invalid change.
 */
export const policyMessages: Record<PolicyActionResult["kind"], string> = {
  ok: "Saved.",
  "signed-out": "Your session has ended. Sign in again.",
  unavailable: "The change could not be saved. Try again later.",
  "second-factor": "Enter a code from your authenticator to continue.",
  reauthenticate: "Confirm with a code to publish, then publish again.",
  forbidden: "Only HR members may change policies.",
  invalid: "Check the policy.",
  conflict: "This policy changed since you opened it.",
  not_found: "This policy no longer exists.",
  busy: "Many changes are being made at once. Try again shortly.",
  needs_reassignment: "The change could not be saved.",
  revoke_first: "The change could not be saved.",
  last_people_manager: "The change could not be saved.",
  self_change: "The change could not be saved.",
  root_change: "The change could not be saved.",
  account_pending: "The change could not be saved.",
  ban_pending: "The change could not be saved.",
  auth_failed: "The change could not be saved.",
};

/**
 * The message above a policy form after a refused change, with the one link that helps: sign in,
 * enter a code, confirm with a fresh code, reload, or go back to the list.
 */
export function PolicyResult({
  result,
  page,
}: {
  result: PolicyActionResult | null;
  page: string;
}) {
  if (!result || result.kind === "ok") return null;
  const back = encodeURIComponent(page);
  const link = (() => {
    switch (result.kind) {
      case "signed-out":
        return <a href={`/login?next=${back}`}>Sign in</a>;
      case "second-factor":
        return <a href={`/auth/two-factor?returnTo=${back}`}>Enter a code</a>;
      case "reauthenticate":
        return <a href={result.to}>Confirm with a code</a>;
      case "conflict":
        return <a href={page}>Reload this page</a>;
      case "not_found":
        return (
          <Link href="/admin/policies" prefetch={false}>
            Back to Policies
          </Link>
        );
      default:
        return null;
    }
  })();
  const words =
    result.kind === "conflict"
      ? `${policyMessages.conflict} Your entries are kept until you reload.`
      : result.kind === "invalid"
        ? result.message
        : policyMessages[result.kind];
  return (
    <div role="alert" className={styles.message}>
      <p>{words}</p>
      {link ? <p>{link}</p> : null}
    </div>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
