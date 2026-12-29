"use client";

import { useActionState } from "react";

import type { DraftResult } from "./types";
import styles from "./forms.module.css";

type Action = (previous: DraftResult | null, form: FormData) => Promise<DraftResult>;

/** A discard cut off by an outage may or may not have removed the draft. */
export const discardUnknownWords =
  "The draft may not have been discarded. Reload the page to see whether it's still there.";

const refusedWords: Partial<Record<DraftResult["kind"], string>> = {
  unavailable: discardUnknownWords,
  conflict: "This draft changed in another window. Reload the page and try again.",
  forbidden: "This page was opened from another site. Reload it and try again.",
};

/** Removes the member's draft of a form: a discarded draft can't be brought back. */
export function DiscardDraft({
  formId,
  version,
  label,
  action,
}: {
  formId: string;
  version: number;
  label: string;
  action: Action;
}) {
  const [result, run, pending] = useActionState(action, null);
  const refused = result
    ? (refusedWords[result.kind] ?? "The draft couldn't be discarded just now. Try again.")
    : null;
  return (
    <form action={run} className={styles.actions}>
      <input type="hidden" name="formId" value={formId} />
      <input type="hidden" name="version" value={String(version)} />
      <button type="submit" disabled={pending} aria-label={label}>
        Discard draft
      </button>
      {refused ? (
        <span role="alert" className={styles.error}>
          {refused}
        </span>
      ) : null}
    </form>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
