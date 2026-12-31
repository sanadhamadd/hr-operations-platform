import "server-only";

import { assertFreshProof, sensitiveChangeFreshSeconds, type FreshProof } from "@/lib/auth/session";

import { assertCapabilities, DataUnavailable, type Capabilities } from "../internal/policy";
import {
  contentService,
  ContentServiceError,
  SuggestionNotPending,
  type SuggestionEdit,
} from "../internal/privileged/content-service";
import {
  suggestionService,
  SuggestionServiceError,
  type SuggestionInput,
} from "../internal/privileged/suggestion-service";
import { actingUserFor } from "./acting-user";
import { recordSuggestionDecisionRead } from "./suggestions";

/*
 * FAQ suggestions: a member sends one and withdraws their own while it waits, through the
 * suggestion service, needing no recent code, as these are their own words about their own
 * reading; HR approves one by editing the FAQ, or rejects it with a note, through the content
 * service, with a recent code, as for every FAQ change. Each call checks the viewer's
 * capabilities and makes exactly one service call, which checks the actor again in its
 * transaction. Each decision is one wrapper, so a check every decision needs goes at its top.
 */

/** How recent the code behind approving or rejecting a suggestion must be, in seconds. */
export const freshSuggestionDecision = sensitiveChangeFreshSeconds;

export type SuggestionRefusalCode =
  | Exclude<SuggestionServiceError["code"] | ContentServiceError["code"], "busy">
  | "suggestion_decided"
  | "suggestion_withdrawn"
  | "suggestion_expired"
  | "unavailable"
  /** A decision reads the words, and the access log couldn't record that: nothing was written. */
  | "answers_hidden";

/**
 * A suggestion the service or the data layer refused; the action maps the code to its words and
 * never shows the message. "not_found" covers an FAQ the viewer can't read and a suggestion that
 * isn't theirs alike, so neither says which.
 */
export class SuggestionRefused extends Error {
  constructor(
    readonly code: SuggestionRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "SuggestionRefused";
  }
}

async function change<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof SuggestionNotPending) {
      throw new SuggestionRefused(`suggestion_${error.state}`, error.message);
    }
    if (error instanceof SuggestionServiceError || error instanceof ContentServiceError) {
      // Still busy after the service's own retries: for the member, try again later.
      throw new SuggestionRefused(
        error.code === "busy" ? "unavailable" : error.code,
        error.message,
      );
    }
    if (error instanceof DataUnavailable) {
      throw new SuggestionRefused("unavailable", "The records could not be reached.");
    }
    throw error;
  }
}

/** Sends a suggestion for an FAQ the viewer reads: a required reason, and wording or null. */
export async function suggestChange(
  caps: Capabilities,
  faqId: string,
  input: SuggestionInput,
  options: { requestId: string },
): Promise<{ id: string }> {
  assertCapabilities(caps);
  const user = actingUserFor(caps);
  return change(() =>
    suggestionService().suggest(user, faqId, input, { requestId: options.requestId }),
  );
}

/** Withdraws the viewer's own suggestion while it waits. */
export async function withdrawSuggestion(
  caps: Capabilities,
  id: string,
  options: { requestId: string },
): Promise<void> {
  assertCapabilities(caps);
  const user = actingUserFor(caps);
  return change(() => suggestionService().withdraw(user, id, { requestId: options.requestId }));
}

function hrActorFor(proof: FreshProof, caps: Capabilities) {
  assertCapabilities(caps);
  assertFreshProof(proof, caps, freshSuggestionDecision);
  if (!caps.isHr) {
    throw new SuggestionRefused("not_authorized", "Only HR members may decide suggestions.");
  }
  return actingUserFor(caps);
}

/** Refuses a decision whose reading of the words the access log couldn't record. */
async function refuseUnrecorded(caps: Capabilities, id: string, requestId: string) {
  const { opening } = await change(() => recordSuggestionDecisionRead(caps, id, { requestId }));
  if (opening === "hidden") {
    throw new SuggestionRefused(
      "answers_hidden",
      "The decision was not made: reading the suggestion could not be recorded.",
    );
  }
}

/**
 * HR approves a waiting suggestion by their own edit of its FAQ (or of the FAQ it was merged
 * into), at the version the editor opened. "conflict" means the FAQ changed since it was opened.
 */
export async function approveSuggestion(
  proof: FreshProof,
  caps: Capabilities,
  id: string,
  edit: SuggestionEdit,
  options: { requestId: string },
): Promise<{ faqId: string; version: number; number: number }> {
  const user = hrActorFor(proof, caps);
  await refuseUnrecorded(caps, id, options.requestId);
  return change(() =>
    contentService().approveSuggestion(user, id, edit, { requestId: options.requestId }),
  );
}

/** HR rejects a waiting suggestion with a note the suggester reads while the words are kept. */
export async function rejectSuggestion(
  proof: FreshProof,
  caps: Capabilities,
  id: string,
  note: string,
  options: { requestId: string },
): Promise<void> {
  const user = hrActorFor(proof, caps);
  await refuseUnrecorded(caps, id, options.requestId);
  return change(() =>
    contentService().rejectSuggestion(user, id, note, { requestId: options.requestId }),
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
