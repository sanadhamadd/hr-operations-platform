/*
 * Rejecting an FAQ suggestion: what the action answers and what the form says. The note is long
 * enough to outlast a code, so a code that ran out keeps it on the page and opens the challenge in
 * a new tab. The stale words are the ones every HR page uses for a suggestion that no longer waits.
 */

import { answersHiddenWords, selfSuggestionWords, staleSuggestionWords } from "./suggestion-words";

export type RejectSuggestionResult =
  | { kind: "ok" }
  | { kind: "invalid"; message: string }
  | { kind: "decided" }
  | { kind: "withdrawn" }
  | { kind: "expired" }
  | { kind: "answers_hidden" }
  | { kind: "reauthenticate"; to: string }
  | { kind: "signed-out" }
  | { kind: "second-factor" }
  | { kind: "forbidden" }
  | { kind: "self_change" }
  | { kind: "not_found" }
  | { kind: "unavailable" };

/** The longest note, as the content service and the database allow. */
export const rejectNoteLimit = 1000;

export const rejectSuggestionWords: Record<
  Exclude<RejectSuggestionResult["kind"], "ok" | "invalid">,
  string
> = {
  ...staleSuggestionWords,
  answers_hidden: answersHiddenWords,
  reauthenticate:
    "Confirm with a code to continue. The code opens in a new tab and your note stays here: submit again once it's confirmed.",
  "signed-out": "Your session ended. Sign in in a new tab, then submit again.",
  "second-factor": "Enter your code in a new tab, then submit again.",
  forbidden: "You can't decide suggestions.",
  self_change: selfSuggestionWords,
  not_found: "This suggestion no longer exists.",
  unavailable: "Not available right now. Try again shortly.",
};

/** Results after which the page is read again, so it shows the suggestion as it now is. */
export const reloadAfter: ReadonlySet<RejectSuggestionResult["kind"]> = new Set([
  "ok",
  "decided",
  "withdrawn",
  "expired",
  "not_found",
]);

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
