"use server";

import { randomUUID } from "node:crypto";

import { revalidatePath } from "next/cache";

import { safeReturnTo } from "@/lib/auth/redirect";
import { requireHrAction } from "@/lib/auth/session";
import {
  createPolicy,
  discardPolicyDraft,
  freshPolicyChanges,
  PolicyChangeRefused,
  publishPolicy,
  savePolicyDraft,
} from "@/lib/data/access/policy-changes";

import {
  expiredCodeResult,
  logAction,
  sameOriginAction,
  toGateResult,
} from "../people/action-gate";
import { readFields, type ActionResult } from "../people/action-results";

/*
 * The HR policy actions. Each one, in this order: refuses a post from another site, asks the
 * session for an HR member (with a code from the last five minutes for publishing), and only then
 * reads its form. Any HR member may change policies; the content service checks again.
 */

/** The people actions' results, except that success names the policy rather than a person. */
export type PolicyActionResult =
  | Exclude<ActionResult, { kind: "ok" }>
  | { kind: "ok"; requestId: string; version?: number; policyId?: string };

type Previous = PolicyActionResult | null;
type Form = Record<string, string | undefined>;
type Invalid = Extract<ActionResult, { kind: "invalid" }>;

const fields = {
  createPolicy: ["slug", "title"],
  savePolicyDraft: ["id", "version", "title", "sections"],
  publishPolicy: ["id", "version", "changeNote"],
  discardPolicyDraft: ["id", "version"],
} as const;

const objectIdPattern = /^[0-9a-f]{24}$/;
const maxSectionsField = 2_200_000;

class FieldError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

const isInvalid = (value: Form | Invalid): value is Invalid => value.kind === "invalid";

/** The policy's editor page from the form's id, or the list; nothing is said about the id. */
function policyPage(form: FormData): string {
  const id = form.get("id");
  const page =
    typeof id === "string" && objectIdPattern.test(id)
      ? `/admin/policies/${id}`
      : "/admin/policies";
  return safeReturnTo(page, "/admin/policies");
}

function recordId(form: Form): string {
  const value = form.id ?? "";
  if (!objectIdPattern.test(value)) throw new FieldError("id", "This is not a record id.");
  return value;
}

function version(form: Form): number {
  const value = form.version ?? "";
  const number = Number(value);
  if (!/^\d{1,9}$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    throw new FieldError("version", "This is not a record version.");
  }
  return number;
}

/** The sections, sent by the editor as one JSON list; their shape is checked by the service. */
function sectionsOf(form: Form): { sectionId?: string; heading: string; body: string }[] {
  const value = form.sections ?? "";
  if (value.length > maxSectionsField) throw new FieldError("sections", "The policy is too long.");
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw new FieldError("sections", "The sections could not be read.");
  }
}

function refusal(error: PolicyChangeRefused): PolicyActionResult {
  switch (error.code) {
    case "not_authorized":
      return { kind: "forbidden" };
    case "invalid_input":
      return { kind: "invalid", message: error.message };
    case "conflict":
      return { kind: "conflict", message: error.message };
    case "not_found":
    case "busy":
    case "unavailable":
      return { kind: error.code };
    default:
      return { kind: "unavailable" };
  }
}

async function run<T>(
  action: keyof typeof fields,
  form: FormData,
  parse: (values: Form) => T,
  makeChange: (input: T, requestId: string) => Promise<{ version?: number; policyId?: string }>,
): Promise<PolicyActionResult> {
  const values = readFields(form, fields[action]);
  if (isInvalid(values)) return values;
  let input: T;
  try {
    input = parse(values);
  } catch (error) {
    if (error instanceof FieldError) {
      return { kind: "invalid", field: error.field, message: error.message };
    }
    throw error;
  }
  const requestId = randomUUID();
  try {
    const done = await makeChange(input, requestId);
    revalidatePath("/admin/policies", "layout");
    revalidatePath("/policies", "layout");
    return { kind: "ok", requestId, version: done.version, policyId: done.policyId };
  } catch (error) {
    if (error instanceof PolicyChangeRefused) {
      logAction(action, error.code, requestId);
      return refusal(error);
    }
    const expired = expiredCodeResult(error);
    if (expired) return refused(action, expired);
    logAction(action, "failed", requestId);
    return { kind: "unavailable" };
  }
}

async function refused(action: string, gate: Promise<ActionResult>): Promise<PolicyActionResult> {
  const result = await gate;
  logAction(action, result.kind);
  return result;
}

const crossSite = (action: string): PolicyActionResult => {
  logAction(action, "cross-site");
  return { kind: "forbidden" };
};

export async function createPolicyAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("createPolicy");
  const gate = await requireHrAction({ returnTo: "/admin/policies" });
  if (gate.response) {
    return refused("createPolicy", toGateResult(gate.response, "/admin/policies"));
  }
  return run(
    "createPolicy",
    form,
    (values) => ({ slug: values.slug ?? "", title: values.title ?? "" }),
    (input, requestId) => createPolicy(gate.capabilities, input, { requestId }),
  );
}

export async function savePolicyDraftAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("savePolicyDraft");
  const gate = await requireHrAction({ returnTo: policyPage(form) });
  if (gate.response) {
    return refused("savePolicyDraft", toGateResult(gate.response, policyPage(form)));
  }
  return run(
    "savePolicyDraft",
    form,
    (values) => ({
      id: recordId(values),
      version: version(values),
      draft: { title: values.title ?? "", sections: sectionsOf(values) },
    }),
    (input, requestId) =>
      savePolicyDraft(gate.capabilities, input.id, input.version, input.draft, { requestId }),
  );
}

export async function publishPolicyAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("publishPolicy");
  const gate = await requireHrAction({
    freshWithin: freshPolicyChanges.publishPolicy,
    returnTo: policyPage(form),
  });
  if (gate.response) {
    return refused("publishPolicy", toGateResult(gate.response, policyPage(form)));
  }
  return run(
    "publishPolicy",
    form,
    (values) => ({
      id: recordId(values),
      version: version(values),
      changeNote: values.changeNote ?? "",
    }),
    (input, requestId) =>
      publishPolicy(gate.proof!, gate.capabilities, input.id, input.version, input.changeNote, {
        requestId,
      }),
  );
}

export async function discardPolicyDraftAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("discardPolicyDraft");
  const gate = await requireHrAction({ returnTo: policyPage(form) });
  if (gate.response) {
    return refused("discardPolicyDraft", toGateResult(gate.response, policyPage(form)));
  }
  return run(
    "discardPolicyDraft",
    form,
    (values) => ({ id: recordId(values), version: version(values) }),
    (input, requestId) =>
      discardPolicyDraft(gate.capabilities, input.id, input.version, { requestId }),
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
