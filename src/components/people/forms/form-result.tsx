import { resultMessages, type ActionResult } from "@/app/admin/people/action-results";
import Link from "next/link";

import styles from "./forms.module.css";

const fieldWords: Record<string, string> = {
  employeeNumber: "employee number",
  workEmail: "work email",
};

/**
 * The message a refused change shows above its form, with the one link that helps: sign in,
 * enter a code, reload, or go back to the directory. A field's own error is shown on the field,
 * so an invalid result reaches here only for a field the form does not render. Nothing from the
 * server is shown beyond the words in resultMessages and the action's own message.
 */
export function FormResult({
  result,
  page,
  fields,
}: {
  result: ActionResult | null;
  page: string;
  fields: readonly string[];
}) {
  if (!result || result.kind === "ok") return null;
  if (result.kind === "invalid" && result.field && fields.includes(result.field)) return null;
  const back = encodeURIComponent(page);
  const link = (() => {
    switch (result.kind) {
      case "signed-out":
        return <a href={`/auth/login?returnTo=${back}`}>Sign in</a>;
      case "second-factor":
        return <a href={`/auth/two-factor?returnTo=${back}`}>Enter a code</a>;
      case "reauthenticate":
        return <a href={result.to}>Confirm with a code</a>;
      case "conflict":
        return <a href={page}>Reload this page</a>;
      case "not_found":
        return (
          <Link href="/admin/people" prefetch={false}>
            Back to People
          </Link>
        );
      default:
        return null;
    }
  })();
  // The service's own words for a conflict name the field (a duplicate employee number or work
  // email) or the stale record, never a value.
  const words =
    result.kind === "conflict"
      ? `${result.message.replace(/\b(employeeNumber|workEmail)\b/, (key) => fieldWords[key])} Your entries are kept until you reload.`
      : result.kind === "invalid"
        ? result.message
        : resultMessages[result.kind];
  return (
    <div role="alert" className={styles.message}>
      <p>{words}</p>
      {link ? <p>{link}</p> : null}
    </div>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
