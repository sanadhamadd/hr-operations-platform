"use server";

import { randomUUID } from "node:crypto";

import { revalidatePath } from "next/cache";

import { readFields } from "@/app/admin/people/action-results";
import {
  bindingOf,
  decisionFields,
  refusalOf,
  type DecisionResult,
} from "@/components/requests/results";
import { sameOriginAction } from "@/lib/auth/request-origin";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { decideManagerStep, RequestChangeRefused } from "@/lib/data/access/request-changes";

/*
 * A manager's decision on the manager step of a request from someone they manage. Managers have
 * no second factor, so the session alone is enough (decision 8). In this order: refuses a post
 * from another site, asks the session for an active member, and only then reads the form, exactly
 * its listed fields. The request service decides in its transaction whether this member may decide
 * this step; anyone else is told there is no such request.
 */

const log = (outcome: string, requestId: string) =>
  console.warn(
    JSON.stringify({ event: "request-action", action: "decideManagerStep", outcome, requestId }),
  );

export async function decideManagerStepAction(
  _previous: DecisionResult | null,
  form: FormData,
): Promise<DecisionResult> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  const { capabilities } = await requireEmployeeAccess();
  const values = readFields(form, decisionFields.decide);
  if (values.kind === "invalid") return values as Extract<DecisionResult, { kind: "invalid" }>;
  const binding = bindingOf(values as Record<string, string | undefined>, ["manager"]);
  const { outcome, note } = values as Record<string, string | undefined>;
  if (!binding) return { kind: "invalid", message: "This request could not be read." };
  if (outcome !== "approved" && outcome !== "rejected") {
    return { kind: "invalid", message: "Choose to approve or reject." };
  }
  if (outcome === "rejected" && !note) {
    return { kind: "invalid", field: "note", message: "Give a reason to reject this request." };
  }

  const requestId = randomUUID();
  try {
    const { version } = await decideManagerStep(
      capabilities,
      { ...binding, outcome },
      { note, requestId },
    );
    revalidatePath("/approvals", "layout");
    revalidatePath("/admin/requests", "layout");
    revalidatePath("/requests", "layout");
    return { kind: "ok", requestId, version };
  } catch (error) {
    if (error instanceof RequestChangeRefused) {
      log(error.code, requestId);
      return refusalOf(error.code, error.message, "note");
    }
    log("failed", requestId);
    return { kind: "unavailable" };
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
