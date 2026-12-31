"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useActionState, useEffect, useState } from "react";

import styles from "@/components/forms/forms.module.css";
import { rejectSuggestionAction } from "@/app/admin/suggestions/[id]/actions";

import {
  rejectNoteLimit,
  rejectSuggestionWords,
  reloadAfter,
  type RejectSuggestionResult,
} from "./reject-suggestion-results";
import { answersHiddenWords, staleSuggestionWords } from "./suggestion-words";

type Action = (
  previous: RejectSuggestionResult | null,
  form: FormData,
) => Promise<RejectSuggestionResult>;

/** Whether the suggestion still waits and, if not, why: the page's word for its state. */
export type SuggestionStanding = "waiting" | keyof typeof staleSuggestionWords;

/**
 * "Reject": a required note the employee reads while the words are kept. Code first: without a
 * recent code the page offers only the code link, so nothing is typed that a refusal could lose.
 * If the code runs out while HR writes, or access recording goes down, the note stays in the field;
 * the code opens in a new tab and HR submits again after. Nothing typed goes in the address or the
 * browser's storage. The form stays mounted through every reload, keyed by the suggestion alone.
 * It is offered only on a waiting suggestion whose words HR can read; one that stops waiting while
 * the form is open says why, and nothing is left to do.
 */
export function RejectSuggestionForm({
  suggestion,
}: {
  suggestion: {
    id: string;
    standing: SuggestionStanding;
    hidden: boolean;
    fresh: boolean;
    codeLink: string;
  };
}) {
  const [result, submit, pending] = useActionState(rejectSuggestionAction as Action, null);
  const [note, setNote] = useState("");
  // How the form was first shown; a later reload changes what it says, never what was typed.
  const [opened] = useState(
    suggestion.standing !== "waiting" || suggestion.hidden
      ? "none"
      : !suggestion.fresh
        ? "no-code"
        : "form",
  );
  const router = useRouter();
  useEffect(() => {
    if (result && reloadAfter.has(result.kind)) router.refresh();
  }, [result, router]);

  if (opened === "none") return null;
  if (result?.kind === "ok") {
    return (
      <section role="status" aria-labelledby="rejected">
        <h2 id="rejected">Rejected</h2>
        <p>The suggestion is rejected. The employee is told and can read your note.</p>
        <p>
          <Link href="/admin/inbox" prefetch={false}>
            Back to the inbox
          </Link>
        </p>
      </section>
    );
  }
  if (opened === "no-code") {
    return (
      <section aria-labelledby="reject-code">
        <h2 id="reject-code">Reject</h2>
        <p>
          Rejecting needs a code from the last five minutes. Enter one first, then write your note
          here: if your code runs out while you write, you can confirm a new one in another tab
          without losing what you typed.
        </p>
        <p>
          <Link href={suggestion.codeLink} prefetch={false}>
            Enter a code
          </Link>
          , then reload this page.
        </p>
      </section>
    );
  }
  // A suggestion that stopped waiting says why, whether a submit or a reload found it.
  const stopped =
    result?.kind === "decided" || result?.kind === "withdrawn" || result?.kind === "expired"
      ? result.kind
      : suggestion.standing !== "waiting"
        ? suggestion.standing
        : null;
  // Refused as the HR member's own suggestion: no retry can work, so the form closes as well.
  const gone = stopped !== null || result?.kind === "not_found" || result?.kind === "self_change";
  const hidden = !gone && (result?.kind === "answers_hidden" || suggestion.hidden);
  const stale = !gone && !hidden && !suggestion.fresh;
  const message = result
    ? result.kind === "invalid"
      ? result.message
      : rejectSuggestionWords[result.kind]
    : stopped
      ? staleSuggestionWords[stopped]
      : hidden
        ? answersHiddenWords
        : stale
          ? rejectSuggestionWords.reauthenticate
          : null;
  const challenge =
    result?.kind === "reauthenticate"
      ? result.to
      : stale || result?.kind === "second-factor"
        ? suggestion.codeLink
        : result?.kind === "signed-out"
          ? `/login?next=${encodeURIComponent(`/admin/suggestions/${suggestion.id}`)}`
          : null;

  return (
    <form
      action={submit}
      className={styles.form}
      data-action="rejectSuggestion"
      aria-labelledby="reject"
    >
      <h2 id="reject">Reject</h2>
      <p>The employee is told, and reads your note while the suggestion&apos;s words are kept.</p>
      {message ? (
        <div role="alert" className={styles.message}>
          <p>{message}</p>
          {challenge && !gone ? (
            <p>
              <a href={challenge} target="_blank" rel="noopener">
                {result?.kind === "signed-out" ? "Sign in" : "Confirm with a code"} (opens a new
                tab)
              </a>
            </p>
          ) : null}
          {gone ? (
            <p>
              <Link href="/admin/inbox" prefetch={false}>
                Back to the inbox
              </Link>
            </p>
          ) : null}
        </div>
      ) : null}
      <input type="hidden" name="suggestionId" value={suggestion.id} />
      <label htmlFor="reject-note">Note to the employee</label>
      <textarea
        id="reject-note"
        name="note"
        required
        maxLength={rejectNoteLimit}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        disabled={gone}
      />
      <p>
        <button type="submit" disabled={pending || gone}>
          Reject the suggestion
        </button>
      </p>
    </form>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
