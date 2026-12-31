/*
 * What a suggestion action answers, and the fixed words each answer shows. The service's message
 * is never shown: every refusal has one sentence here, and nothing the member typed is echoed.
 */

export type SuggestResult =
  | { kind: "sent" }
  // The session ended, or wants a code: the member signs in or confirms in a new tab, then sends
  // again. The form builds the way back to its FAQ; the action reads nothing to say this.
  | { kind: "signed-out" | "second-factor" }
  | {
      kind:
        | "invalid_input"
        | "already_waiting"
        | "daily_limit"
        | "waiting_limit"
        | "not_found"
        | "unavailable"
        | "forbidden";
    };

export type WithdrawSuggestionResult =
  { kind: "withdrawn" } | { kind: "not_pending" | "not_found" | "unavailable" | "forbidden" };

export const suggestWords: Record<SuggestResult["kind"], string> = {
  sent: "Thank you. HR will look at your suggestion; you'll be told when they decide.",
  invalid_input:
    "Give a reason of up to 1,000 characters, and wording of up to 2,000, without markup or hidden characters.",
  already_waiting:
    "You already have a suggestion waiting for this FAQ. You can withdraw it from My questions.",
  daily_limit: "You've made today's five suggestions. Try again tomorrow.",
  waiting_limit:
    "You have ten suggestions waiting for HR. Wait for some of them to be decided, or withdraw one.",
  not_found: "This FAQ can't take suggestions now.",
  "signed-out": "Your session ended. Sign in in a new tab, then send your suggestion again.",
  "second-factor": "Enter your code in a new tab, then send your suggestion again.",
  unavailable: "Your suggestion couldn't be sent just now. Try again in a moment.",
  forbidden: "This page was opened from another site. Reload it and try again.",
};

export const withdrawSuggestionWords: Record<WithdrawSuggestionResult["kind"], string> = {
  withdrawn: "Your suggestion was withdrawn.",
  not_pending: "This suggestion was already decided, withdrawn or expired, so nothing changed.",
  not_found: "This suggestion can't be found.",
  unavailable: "The suggestion couldn't be withdrawn just now. Try again in a moment.",
  forbidden: "This page was opened from another site. Reload it and try again.",
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
