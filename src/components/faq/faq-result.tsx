import Link from "next/link";

import type { FaqActionResult } from "@/app/admin/faq/actions";

import styles from "./faq.module.css";

const otherwise = "The change could not be saved.";

/**
 * The words a refused FAQ change shows. Nothing from the server is shown beyond these and the
 * service's own message for an invalid change, which names only a field or a limit.
 */
export const faqMessages: Record<FaqActionResult["kind"], string> = {
  ok: "Saved.",
  "signed-out": "Your session has ended. Sign in again.",
  unavailable: "The change could not be saved. Try again later.",
  "second-factor": "Enter a code from your authenticator to continue.",
  reauthenticate: "Confirm with a code to change this FAQ, then submit it again.",
  forbidden: "Only HR members may change FAQs.",
  invalid: "Check the FAQ.",
  conflict: "This FAQ changed since you opened it.",
  not_found: "This FAQ no longer exists.",
  busy: "Many changes are being made at once. Try again shortly.",
  needs_reassignment: otherwise,
  revoke_first: otherwise,
  last_people_manager: otherwise,
  self_change: otherwise,
  root_change: otherwise,
  account_pending: otherwise,
  ban_pending: otherwise,
  auth_failed: otherwise,
};

/**
 * The message above an FAQ form after a refused change, with the one link that helps: sign in,
 * enter a code, confirm with a fresh code, reload, or go back to the list.
 */
export function FaqResult({ result, page }: { result: FaqActionResult | null; page: string }) {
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
          <Link href="/admin/faq" prefetch={false}>
            Back to the FAQ list
          </Link>
        );
      default:
        return null;
    }
  })();
  const words =
    result.kind === "conflict"
      ? `${faqMessages.conflict} Your entries are kept until you reload.`
      : result.kind === "invalid"
        ? result.message
        : faqMessages[result.kind];
  return (
    <div role="alert" className={styles.message}>
      <p>{words}</p>
      {link ? <p>{link}</p> : null}
    </div>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
