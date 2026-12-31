"use server";

import { randomUUID } from "node:crypto";

import { revalidatePath } from "next/cache";

import type { WithdrawSuggestionResult } from "@/components/faq/suggestion-results";
import { sameOriginAction } from "@/lib/auth/request-origin";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { SuggestionRefused, withdrawSuggestion } from "@/lib/data/access/suggestion-changes";

/*
 * Withdrawing the member's own waiting suggestion: the origin, the session, then the suggestion's
 * id alone. The service decides whether it is theirs and still waiting.
 */

export async function withdrawSuggestionAction(
  _previous: WithdrawSuggestionResult | null,
  form: FormData,
): Promise<WithdrawSuggestionResult> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  const { capabilities } = await requireEmployeeAccess();
  const id = form.get("id");
  if (typeof id !== "string") return { kind: "not_found" };
  try {
    await withdrawSuggestion(capabilities, id, { requestId: randomUUID() });
  } catch (error) {
    if (!(error instanceof SuggestionRefused)) throw error;
    if (error.code === "not_pending") {
      revalidatePath("/questions");
      return { kind: "not_pending" };
    }
    return { kind: error.code === "unavailable" ? "unavailable" : "not_found" };
  }
  revalidatePath("/questions");
  return { kind: "withdrawn" };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
