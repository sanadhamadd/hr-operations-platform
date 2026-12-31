import "server-only";

import { assertCapabilities, DataUnavailable, type Capabilities } from "../internal/policy";
import {
  suggestionService,
  SuggestionServiceError,
  type SuggestionInput,
} from "../internal/privileged/suggestion-service";
import { actingUserFor } from "./acting-user";

/*
 * A member's FAQ suggestions, through the suggestion service: sending one and withdrawing their
 * own while it waits. These are a member's own words about their own reading, so they need no
 * recent code. Each call checks the viewer's capabilities and makes exactly one service call; the
 * service checks the member again in its transaction. HR's decisions are made elsewhere.
 */

export type SuggestionRefusalCode = Exclude<SuggestionServiceError["code"], "busy"> | "unavailable";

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
    if (error instanceof SuggestionServiceError) {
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

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
