import type { RequestState, StepKind, StepState } from "@/lib/data/access/requests";

/** Days as every request page shows them: the UTC day, so all members see the same date. */
export const dayFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

export const stepWords: Record<StepKind, string> = { manager: "Your manager", hr: "HR" };

export const stateWords: Record<RequestState, string> = {
  pending: "Waiting",
  approved: "Approved",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
  closed: "Closed by HR",
};

export const stepStateWords: Record<StepState, string> = {
  waiting: "Not reached yet",
  pending: "Deciding now",
  approved: "Approved",
  rejected: "Rejected",
  skipped: "Skipped",
  withdrawn: "Withdrawn",
  closed: "Closed",
};

/** One line for a request's state: who it waits on, or how and when it ended. */
export function stateLine(request: {
  state: RequestState;
  waitingOn: StepKind | null;
  finalAt: Date | null;
}): string {
  if (request.state === "pending") {
    return request.waitingOn
      ? `Waiting for ${stepWords[request.waitingOn].replace(/^Your/, "your")}`
      : "Waiting";
  }
  const day = request.finalAt ? `, ${dayFormat.format(request.finalAt)}` : "";
  return `${stateWords[request.state]}${day}`;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
