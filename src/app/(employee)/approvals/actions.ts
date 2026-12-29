"use server";

import { randomUUID } from "node:crypto";

import { revalidatePath } from "next/cache";

import { expiredCodeResult, toGateResult } from "@/app/admin/people/action-gate";
import { readFields } from "@/app/admin/people/action-results";
import {
  bindingOf,
  decisionFields,
  fromGate,
  pageOf,
  refusalOf,
  type DecisionResult,
} from "@/components/requests/results";
import { sameOriginAction } from "@/lib/auth/request-origin";
import { requireEmployeeAccess, requireHrAction, type FreshProof } from "@/lib/auth/session";
import { freshChallengePath } from "@/lib/auth/two-factor";
import {
  decideManagerStep,
  RequestChangeRefused,
  requestFreshChanges,
} from "@/lib/data/access/request-changes";

/*
 * A manager's decision on the manager step of a request from someone they manage. Managers have
 * no second factor, so the session alone is enough. A manager who is an HR member decides with a
 * code from the last five minutes, as HR members do everywhere: without one they are sent for a
 * code and back to this request's page. In this order: refuses a post from another site, asks the
 * session for an active member (and, for an HR member, that code), and only then reads the form,
 * exactly its listed fields. The request service decides in its transaction whether this member
 * may decide this step; anyone else is told there is no such request.
 */

const approvalsPage = "/approvals";

const log = (outcome: string, requestId?: string) =>
  console.warn(
    JSON.stringify({ event: "request-action", action: "decideManagerStep", outcome, requestId }),
  );

export async function decideManagerStepAction(
  _previous: DecisionResult | null,
  form: FormData,
): Promise<DecisionResult> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  let { capabilities } = await requireEmployeeAccess();
  let proof: FreshProof | null = null;
  if (capabilities.isHr) {
    const page = pageOf(form.get("id"), approvalsPage);
    const gate = await requireHrAction({
      freshWithin: requestFreshChanges.decideManagerStep,
      returnTo: page,
    });
    if (gate.response) {
      log("refused");
      return fromGate(await toGateResult(gate.response, page));
    }
    capabilities = gate.capabilities;
    proof = gate.proof!;
  }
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
      proof,
      capabilities,
      { ...binding, outcome },
      { note, requestId },
    );
    revalidatePath(approvalsPage, "layout");
    revalidatePath("/admin/requests", "layout");
    revalidatePath("/requests", "layout");
    return { kind: "ok", requestId, version };
  } catch (error) {
    if (error instanceof RequestChangeRefused) {
      log(error.code, requestId);
      // Made HR since the session was read: sent for a code like any HR member, nothing written.
      if (error.code === "fresh_code_needed") {
        return {
          kind: "reauthenticate",
          to: freshChallengePath(pageOf(form.get("id"), approvalsPage)),
        };
      }
      return refusalOf(error.code, error.message, "note");
    }
    const expired = expiredCodeResult(error);
    if (expired) {
      log("refused", requestId);
      return fromGate(await expired);
    }
    log("failed", requestId);
    return { kind: "unavailable" };
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
