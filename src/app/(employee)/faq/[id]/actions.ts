"use server";

import { randomUUID } from "node:crypto";

import type { SuggestResult } from "@/components/faq/suggestion-results";
import { sameOriginAction } from "@/lib/auth/request-origin";
import { authorizeApiRequest } from "@/lib/auth/session";
import { suggestChange, SuggestionRefused } from "@/lib/data/access/suggestion-changes";

/*
 * Suggesting a change to an FAQ. In this order: refuses a post from another site, asks the
 * session for an active member, and only then reads the form, exactly its three fields. The
 * session is asked without a redirect (the same decision as every member page), so a member who
 * wrote for long and whose session ended keeps the text and signs in in a new tab; the action
 * scan allows this for this action alone, and requires the refusal to return at once. Whether
 * the member may suggest, and on this FAQ, is the suggestion service's to say in its
 * transaction; each refusal answers with a fixed sentence.
 */

/** The session's refusal as this form's result, read from the response alone. */
async function sessionRefused(response: Response): Promise<SuggestResult> {
  if (response.status === 401) return { kind: "signed-out" };
  if (response.status === 503) return { kind: "unavailable" };
  const body: unknown = await response.json().catch(() => null);
  if (
    response.status === 403 &&
    typeof body === "object" &&
    body !== null &&
    (body as { error?: unknown }).error === "second-factor"
  ) {
    return { kind: "second-factor" };
  }
  // No membership, disabled, or not a member who may use the portal.
  return { kind: "not_found" };
}

export async function suggestChangeAction(
  _previous: SuggestResult | null,
  form: FormData,
): Promise<SuggestResult> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  const gate = await authorizeApiRequest("employee");
  if (gate.response) return await sessionRefused(gate.response);
  const { capabilities } = gate.viewer;
  const faqId = form.get("faqId");
  const reason = form.get("reason");
  const wording = form.get("wording");
  if (typeof faqId !== "string" || typeof reason !== "string") return { kind: "invalid_input" };
  try {
    await suggestChange(
      capabilities,
      faqId,
      { reason, wording: typeof wording === "string" ? wording : null },
      { requestId: randomUUID() },
    );
    return { kind: "sent" };
  } catch (error) {
    if (!(error instanceof SuggestionRefused)) throw error;
    switch (error.code) {
      case "invalid_input":
      case "already_waiting":
      case "daily_limit":
      case "waiting_limit":
      case "unavailable":
        return { kind: error.code };
      // HR, or a member no longer active: answered as for an FAQ that can't take suggestions.
      default:
        return { kind: "not_found" };
    }
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
