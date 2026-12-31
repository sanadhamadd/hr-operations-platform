"use server";

import { randomUUID } from "node:crypto";

import { revalidatePath } from "next/cache";

import type { RejectSuggestionResult } from "@/components/suggestions/reject-suggestion-results";
import { safeReturnTo } from "@/lib/auth/redirect";
import { requireHrAction } from "@/lib/auth/session";
import {
  freshSuggestionDecision,
  rejectSuggestion,
  SuggestionRefused,
} from "@/lib/data/access/suggestion-changes";

import {
  expiredCodeResult,
  logAction,
  sameOriginAction,
  toGateResult,
} from "../../people/action-gate";
import { readFields } from "../../people/action-results";

/*
 * Rejecting an FAQ suggestion with a note the employee reads, from the suggestion's page. In this
 * order: refuses a post from another site, asks the session for an HR member with a recent code,
 * and only then reads the form, exactly its two fields. The wrapper records that HR reads the
 * words before the content service checks the suggestion again in its transaction; while that
 * can't be recorded, nothing is decided.
 */

const suggestionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The suggestion's page from the form's id, or the inbox; nothing is said about the id. */
function suggestionPage(form: FormData): string {
  const id = form.get("suggestionId");
  return safeReturnTo(
    typeof id === "string" && suggestionIdPattern.test(id)
      ? `/admin/suggestions/${id}`
      : "/admin/inbox",
    "/admin/inbox",
  );
}

/** A gate refusal as this form's result. */
function asResult(result: { kind: string; to?: string }): RejectSuggestionResult {
  switch (result.kind) {
    case "signed-out":
    case "second-factor":
    case "unavailable":
      return { kind: result.kind };
    case "reauthenticate":
      return typeof result.to === "string"
        ? { kind: "reauthenticate", to: result.to }
        : { kind: "forbidden" };
    default:
      return { kind: "forbidden" };
  }
}

/** A refusal from the wrapper or the service as this form's result; never its message but one. */
function refusal(error: SuggestionRefused): RejectSuggestionResult {
  switch (error.code) {
    case "invalid_input":
      return { kind: "invalid", message: error.message };
    case "suggestion_decided":
      return { kind: "decided" };
    case "suggestion_withdrawn":
      return { kind: "withdrawn" };
    case "suggestion_expired":
      return { kind: "expired" };
    case "answers_hidden":
    case "not_found":
    case "unavailable":
    case "self_change":
      return { kind: error.code };
    default:
      return { kind: "forbidden" };
  }
}

export async function rejectSuggestionAction(
  _previous: RejectSuggestionResult | null,
  form: FormData,
): Promise<RejectSuggestionResult> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  const gate = await requireHrAction({
    freshWithin: freshSuggestionDecision,
    returnTo: suggestionPage(form),
  });
  if (gate.response) {
    logAction("rejectSuggestion", "refused");
    return asResult(await toGateResult(gate.response, suggestionPage(form)));
  }
  const values = readFields(form, ["suggestionId", "note"]);
  if (values.kind === "invalid") return { kind: "invalid", message: String(values.message) };
  const fields = values as Record<string, string | undefined>;
  const id = fields.suggestionId ?? "";
  if (!suggestionIdPattern.test(id))
    return { kind: "invalid", message: "This is not a suggestion." };
  const requestId = randomUUID();
  try {
    await rejectSuggestion(gate.proof!, gate.capabilities, id, fields.note ?? "", { requestId });
    revalidatePath("/admin", "layout");
    return { kind: "ok" };
  } catch (error) {
    if (error instanceof SuggestionRefused) {
      logAction("rejectSuggestion", error.code, requestId);
      return refusal(error);
    }
    const expired = expiredCodeResult(error);
    if (expired) {
      logAction("rejectSuggestion", "refused", requestId);
      return asResult(await expired);
    }
    logAction("rejectSuggestion", "failed", requestId);
    return { kind: "unavailable" };
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
