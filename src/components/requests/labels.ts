import type { DecisionResult } from "./results";

/*
 * The words the decision pages show. A decision's note or reason is shown to the requester, so
 * every field for one says so, in one sentence used by every form.
 */

/** Shown beside every note and reason field, tied to it with aria-describedby. */
export const noteNotice = "The employee will see this note.";

/** How a step reads on a decider's page, where "your manager" would be wrong. */
export const deciderStepWords = { manager: "Manager", hr: "HR" } as const;

export const outcomeWords = {
  approved: "Approved",
  rejected: "Rejected",
  skipped: "Skipped",
  withdrawn: "Withdrawn by the employee",
  closed: "Closed by HR",
} as const;

/** An approval's words are a note; a rejection, skip or close gives a reason. */
export const noteLabelFor = (outcome: keyof typeof outcomeWords) =>
  outcome === "approved" ? "Note" : "Reason";

export const resultWords: Record<Exclude<DecisionResult["kind"], "ok" | "invalid">, string> = {
  "signed-out": "Your session has ended. Sign in again.",
  "second-factor": "Enter a code from your authenticator to continue.",
  reauthenticate:
    "Your code is more than five minutes old, so nothing was saved, and what you typed can't be kept. Enter a new code, then type the note or reason again.",
  forbidden: "You can't act on this request.",
  not_found: "This request is no longer available to you.",
  changed: "This request changed since you opened it. The page now shows it as it is.",
  already_decided: "This request has already been decided. The page now shows how.",
  rate_limited: "You've reached today's limit of decisions. Try again tomorrow.",
  busy: "Not available right now. Try again shortly.",
  requester_left:
    "The requester has left, so this step can't be moved on. Close the request instead; the page now offers it.",
  unavailable: "Not available right now. Try again shortly.",
};

/** Results after which the page is read again, so it shows the request as it now is. */
export const refreshAfter: ReadonlySet<DecisionResult["kind"]> = new Set([
  "changed",
  "already_decided",
  "not_found",
  "requester_left",
]);

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
