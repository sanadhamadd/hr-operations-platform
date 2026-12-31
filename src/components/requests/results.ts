/*
 * What the decision actions read and return, shared by the manager's and HR's actions and by
 * their forms. Nothing here imports the server, the session or the data layer, so the forms can
 * use it. Every form posts the binding (the request as its page showed it) in hidden fields named
 * here, beside its own fields, and no form has two fields of one name: readFields refuses a field
 * sent twice and any field not listed.
 */

/** The hidden fields every decision form posts. */
export const bindingFields = ["id", "version", "stepIndex", "stepKind"] as const;

/** The fields each action reads; a field ending in "?" may be left out or empty. */
export const decisionFields = {
  decide: [...bindingFields, "outcome", "note?"],
  reason: [...bindingFields, "reason"],
} as const;

/** Whether the viewer manages people (role manager or HR), as the request service decides. */
export const decidesManagerSteps = (caps: { role: string | null; isHr: boolean }) =>
  caps.role === "manager" || caps.role === "hr" || caps.isHr;

/** The most characters a note or reason holds, as the request service allows. */
export const noteLimit = 500;

export type DecisionResult =
  | { kind: "ok"; requestId: string; version: number }
  | { kind: "signed-out" }
  | { kind: "second-factor" }
  | { kind: "reauthenticate"; to: string }
  | { kind: "forbidden" }
  | { kind: "invalid"; field?: string; message: string }
  | { kind: "not_found" }
  | { kind: "changed" }
  | { kind: "already_decided" }
  | { kind: "rate_limited" }
  | { kind: "busy" }
  | { kind: "requester_left" }
  | { kind: "answers_hidden" }
  | { kind: "unavailable" };

type StepKind = "manager" | "hr";
export type Binding = { requestId: string; version: number; stepIndex: number; stepKind: StepKind };

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The binding from a form's fields, or null when any part is not well formed. The step kind must
 * be one the action decides; the service checks every part against the request again.
 */
export function bindingOf(
  values: Record<string, string | undefined>,
  kinds: readonly StepKind[],
): Binding | null {
  const { id = "", version = "", stepIndex = "", stepKind = "" } = values;
  if (!uuidPattern.test(id) || !/^[1-9]\d{0,8}$/.test(version) || !/^\d$/.test(stepIndex)) {
    return null;
  }
  if (!(kinds as readonly string[]).includes(stepKind)) return null;
  return {
    requestId: id,
    version: Number(version),
    stepIndex: Number(stepIndex),
    stepKind: stepKind as StepKind,
  };
}

/** The session's refusal of an action as a decision result; anything unexpected is forbidden. */
export function fromGate(result: { kind: string; to?: string }): DecisionResult {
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

/** The request page a form's id names, or the fallback; nothing is said about the id. */
export function pageOf(id: FormDataEntryValue | null, base: string): string {
  return typeof id === "string" && uuidPattern.test(id) ? `${base}/${id}` : base;
}

/**
 * The service's refusal as a result. not_authorized (one's own request, or the HR step for whoever
 * decided the manager step) is forbidden. requester_left reaches only HR, who already see that the
 * requester has left, when they move on a step a page opened before. invalid_input names the
 * form's free-text field, the only one the action doesn't check itself.
 */
export function refusalOf(code: string, message: string, field: "note" | "reason"): DecisionResult {
  switch (code) {
    case "not_authorized":
      return { kind: "forbidden" };
    case "invalid_input":
      return { kind: "invalid", field, message };
    case "not_found":
    case "changed":
    case "already_decided":
    case "rate_limited":
    case "busy":
    case "requester_left":
    case "answers_hidden":
      return { kind: code };
    default:
      return { kind: "unavailable" };
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
