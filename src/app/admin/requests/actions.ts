"use server";

import { randomUUID } from "node:crypto";

import { revalidatePath } from "next/cache";

import {
  bindingOf,
  decisionFields,
  pageOf,
  refusalOf,
  type Binding,
  type DecisionResult,
} from "@/components/requests/results";
import { requireHrAction } from "@/lib/auth/session";
import {
  closeRequest,
  decideHrStep,
  RequestChangeRefused,
  requestFreshChanges,
  skipManagerStep,
} from "@/lib/data/access/request-changes";

import { logAction, sameOriginAction, toGateResult } from "../people/action-gate";
import { readFields, type ActionResult } from "../people/action-results";

/*
 * HR's request changes: deciding the HR step, moving on a manager step nobody can decide, and
 * closing a request. Each asks for a code from the last five minutes, as other sensitive changes
 * do. In this order: refuses a post from another site, asks the session for an HR member with
 * that code, and only then reads the form, exactly its listed fields. The request service checks
 * the actor and the request again in its transaction.
 */

type Values = Record<string, string | undefined>;
type Change = (binding: Binding, values: Values, requestId: string) => Promise<{ version: number }>;

const requestsPage = "/admin/requests";

/** The session's refusal as a decision result; anything unexpected is forbidden. */
function fromGate(result: ActionResult): DecisionResult {
  switch (result.kind) {
    case "signed-out":
    case "second-factor":
    case "unavailable":
      return { kind: result.kind };
    case "reauthenticate":
      return { kind: "reauthenticate", to: result.to };
    default:
      return { kind: "forbidden" };
  }
}

async function run(
  action: "decideHrStep" | "skipManagerStep" | "closeRequest",
  form: FormData,
  read: (values: Values) => Binding | DecisionResult,
  change: Change,
): Promise<DecisionResult> {
  const values = readFields(
    form,
    action === "decideHrStep" ? decisionFields.decide : decisionFields.reason,
  );
  if (values.kind === "invalid") return values as Extract<DecisionResult, { kind: "invalid" }>;
  const binding = read(values as Values);
  if ("kind" in binding) return binding;
  const requestId = randomUUID();
  try {
    const { version } = await change(binding, values as Values, requestId);
    revalidatePath(requestsPage, "layout");
    revalidatePath("/admin/inbox");
    revalidatePath("/approvals", "layout");
    revalidatePath("/requests", "layout");
    return { kind: "ok", requestId, version };
  } catch (error) {
    if (error instanceof RequestChangeRefused) {
      logAction(action, error.code, requestId);
      return refusalOf(error.code, error.message, action === "decideHrStep" ? "note" : "reason");
    }
    logAction(action, "failed", requestId);
    return { kind: "unavailable" };
  }
}

const unreadable: DecisionResult = { kind: "invalid", message: "This request could not be read." };

/** A skip or close's binding, with its reason required. */
const withReason = (kinds: readonly ("manager" | "hr")[]) => (values: Values) =>
  bindingOf(values, kinds) ?? unreadable;

export async function decideHrStepAction(_previous: DecisionResult | null, form: FormData) {
  if (!(await sameOriginAction())) return { kind: "forbidden" } as DecisionResult;
  const gate = await requireHrAction({
    freshWithin: requestFreshChanges.decideHrStep,
    returnTo: pageOf(form.get("id"), requestsPage),
  });
  const page = pageOf(form.get("id"), requestsPage);
  if (gate.response) {
    logAction("decideHrStep", "refused");
    return fromGate(await toGateResult(gate.response, page));
  }
  return run(
    "decideHrStep",
    form,
    (values) => {
      const binding = bindingOf(values, ["hr"]);
      if (!binding) return unreadable;
      if (values.outcome !== "approved" && values.outcome !== "rejected") {
        return { kind: "invalid", message: "Choose to approve or reject." };
      }
      if (values.outcome === "rejected" && !values.note) {
        return { kind: "invalid", field: "note", message: "Give a reason to reject this request." };
      }
      return binding;
    },
    (binding, values, requestId) =>
      decideHrStep(
        gate.proof!,
        gate.capabilities,
        { ...binding, outcome: values.outcome as "approved" | "rejected" },
        { note: values.note, requestId },
      ),
  );
}

export async function skipManagerStepAction(_previous: DecisionResult | null, form: FormData) {
  if (!(await sameOriginAction())) return { kind: "forbidden" } as DecisionResult;
  const gate = await requireHrAction({
    freshWithin: requestFreshChanges.skipManagerStep,
    returnTo: pageOf(form.get("id"), requestsPage),
  });
  const page = pageOf(form.get("id"), requestsPage);
  if (gate.response) {
    logAction("skipManagerStep", "refused");
    return fromGate(await toGateResult(gate.response, page));
  }
  return run(
    "skipManagerStep",
    form,
    (values) => {
      const binding = bindingOf(values, ["manager"]);
      return binding && binding.stepIndex === 0 ? binding : unreadable;
    },
    (binding, values, requestId) =>
      skipManagerStep(
        gate.proof!,
        gate.capabilities,
        {
          requestId: binding.requestId,
          version: binding.version,
          stepIndex: 0,
          stepKind: "manager",
        },
        { reason: values.reason ?? "", requestId },
      ),
  );
}

export async function closeRequestAction(_previous: DecisionResult | null, form: FormData) {
  if (!(await sameOriginAction())) return { kind: "forbidden" } as DecisionResult;
  const gate = await requireHrAction({
    freshWithin: requestFreshChanges.closeRequest,
    returnTo: pageOf(form.get("id"), requestsPage),
  });
  const page = pageOf(form.get("id"), requestsPage);
  if (gate.response) {
    logAction("closeRequest", "refused");
    return fromGate(await toGateResult(gate.response, page));
  }
  return run("closeRequest", form, withReason(["manager", "hr"]), (binding, values, requestId) =>
    closeRequest(gate.proof!, gate.capabilities, binding, {
      reason: values.reason ?? "",
      requestId,
    }),
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
