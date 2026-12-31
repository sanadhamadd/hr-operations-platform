"use server";

import { randomUUID } from "node:crypto";

import { revalidatePath } from "next/cache";

import { noForm } from "@/components/faq/labels";
import { safeReturnTo } from "@/lib/auth/redirect";
import { requireHrAction } from "@/lib/auth/session";
import {
  answerGroup,
  confirmFaq,
  createFaq,
  editFaq,
  FaqChangeRefused,
  freshFaqChanges,
  freshGroupAnswer,
  mergeFaq,
  restoreFaq,
  splitFaq,
  type GroupReach,
} from "@/lib/data/access/faq-changes";
import { getFaqForEdit } from "@/lib/data/access/faqs";

import {
  expiredCodeResult,
  logAction,
  sameOriginAction,
  toGateResult,
} from "../people/action-gate";
import { readFields, type ActionResult } from "../people/action-results";

/*
 * The HR FAQ actions. An FAQ has no draft, so every change reaches members at once and asks for a
 * code from the last five minutes, as publishing a policy does. Each one, in this order: refuses a
 * post from another site, asks the session for an HR member with that code, and only then reads
 * its form. The change is audited under this action's request id; the content service checks the
 * actor and the content again.
 */

/**
 * The people actions' results, except that success names the FAQ rather than a person. Answering
 * a question group adds who was told, as HR may see it; a group resolved first by someone else;
 * and, when the FAQ it edits changed meanwhile, the FAQ's current version, for HR to choose.
 */
export type FaqActionResult =
  | Exclude<ActionResult, { kind: "ok" } | { kind: "conflict" }>
  | { kind: "conflict"; message: string; latestVersion?: number }
  | { kind: "group_resolved" }
  | {
      kind: "ok";
      requestId: string;
      version?: number;
      number?: number;
      faqId?: string;
      reach?: GroupReach;
    };

type Previous = FaqActionResult | null;
type Form = Record<string, string | undefined>;
type Invalid = Extract<ActionResult, { kind: "invalid" }>;

const content = ["question", "answer", "audiences", "phrasings", "linkedSections"] as const;
/** Optional, so a form without a picker (the split form) leaves a link as the service decides. */
const linkField = "linkedForm?";
const fields = {
  createFaq: [...content, linkField],
  editFaq: ["id", "version", ...content, linkField, "reason"],
  restoreFaq: ["id", "version", "number", "reason"],
  confirmFaq: ["id", "version"],
  mergeFaq: ["id", "version", "into", "intoVersion", "reason"],
  splitFaq: ["id", "version", ...content, linkField, "reason"],
  // A new FAQ has no id, version or reason; an edit of an existing one has all three.
  answerGroup: ["groupId", "id?", "version?", ...content, linkField, "reason?"],
} as const;

const groupIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const objectIdPattern = /^[0-9a-f]{24}$/;
/** Far above what the service accepts for any list, so only nonsense is cut off here. */
const maxListField = 200_000;

class FieldError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

const isInvalid = (value: Form | Invalid): value is Invalid => value.kind === "invalid";

const validId = (form: FormData) => {
  const id = form.get("id");
  return typeof id === "string" && objectIdPattern.test(id) ? id : null;
};

/** The FAQ's editor page from the form's id, or the list; nothing is said about the id. */
function faqPage(form: FormData): string {
  const id = validId(form);
  return safeReturnTo(id ? `/admin/faq/${id}` : "/admin/faq", "/admin/faq");
}

/** The FAQ's history page, where a restore is made from. */
function historyPage(form: FormData): string {
  const id = validId(form);
  return safeReturnTo(id ? `/admin/faq/${id}/history` : "/admin/faq", "/admin/faq");
}

function recordId(form: Form): string {
  const value = form.id ?? "";
  if (!objectIdPattern.test(value)) throw new FieldError("id", "This is not a record id.");
  return value;
}

function positive(
  form: Form,
  field: "version" | "number" | "intoVersion",
  message: string,
): number {
  const value = form[field] ?? "";
  const number = Number(value);
  if (!/^\d{1,9}$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    throw new FieldError(field, message);
  }
  return number;
}

/** A list the editor sends as JSON; what is in it is checked by the service. */
function listOf<T>(form: Form, field: (typeof content)[number]): T[] {
  const value = form[field] ?? "";
  if (value.length > maxListField) throw new FieldError(field, "This list is too long.");
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) throw new Error();
    return parsed as T[];
  } catch {
    throw new FieldError(field, "This list could not be read.");
  }
}

/**
 * The linked form: a form id, null for "no form", or undefined when the form has no picker, which
 * keeps an FAQ's link on edit. Whether the id is an active form is the service's check.
 */
function linkedFormOf(form: Form): string | null | undefined {
  const value = form.linkedForm;
  if (value === undefined) return undefined;
  if (value === noForm) return null;
  if (!objectIdPattern.test(value)) throw new FieldError("linkedForm", "This is not a form.");
  return value;
}

function contentOf(form: Form) {
  return {
    question: form.question ?? "",
    answer: form.answer ?? "",
    audiences: listOf<string>(form, "audiences"),
    phrasings: listOf<string>(form, "phrasings"),
    linkedSections: listOf<{ policyId: string; sectionId: string }>(form, "linkedSections"),
    ...linkedFormField(linkedFormOf(form)),
  };
}

/** Left out when not posted, so "keep the link" reaches the service as no field at all. */
const linkedFormField = (linkedForm: string | null | undefined) =>
  linkedForm === undefined ? {} : { linkedForm };

function refusal(error: FaqChangeRefused): FaqActionResult {
  switch (error.code) {
    case "not_authorized":
      return { kind: "forbidden" };
    case "invalid_input":
      return { kind: "invalid", message: error.message };
    case "conflict":
      return { kind: "conflict", message: error.message };
    case "group_resolved":
      return { kind: "group_resolved" };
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
  makeChange: (
    input: T,
    requestId: string,
  ) => Promise<{ version?: number; number?: number; faqId?: string; reach?: GroupReach }>,
): Promise<FaqActionResult> {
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
    revalidatePath("/admin/faq", "layout");
    return {
      kind: "ok",
      requestId,
      version: done.version,
      number: done.number,
      faqId: done.faqId,
      ...(done.reach ? { reach: done.reach } : {}),
    };
  } catch (error) {
    if (error instanceof FaqChangeRefused) {
      logAction(action, error.code, requestId);
      return refusal(error);
    }
    const expired = expiredCodeResult(error);
    if (expired) return refused(action, expired);
    logAction(action, "failed", requestId);
    return { kind: "unavailable" };
  }
}

async function refused(action: string, gate: Promise<ActionResult>): Promise<FaqActionResult> {
  const result = await gate;
  logAction(action, result.kind);
  return result;
}

const crossSite = (action: string): FaqActionResult => {
  logAction(action, "cross-site");
  return { kind: "forbidden" };
};

export async function createFaqAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("createFaq");
  const gate = await requireHrAction({
    freshWithin: freshFaqChanges.createFaq,
    returnTo: "/admin/faq/new",
  });
  if (gate.response) {
    return refused("createFaq", toGateResult(gate.response, "/admin/faq/new"));
  }
  return run("createFaq", form, contentOf, (input, requestId) =>
    createFaq(gate.proof!, gate.capabilities, input, { requestId }),
  );
}

export async function editFaqAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("editFaq");
  const gate = await requireHrAction({
    freshWithin: freshFaqChanges.editFaq,
    returnTo: faqPage(form),
  });
  if (gate.response) {
    return refused("editFaq", toGateResult(gate.response, faqPage(form)));
  }
  return run(
    "editFaq",
    form,
    (values) => ({
      id: recordId(values),
      version: positive(values, "version", "This is not a record version."),
      content: contentOf(values),
      reason: values.reason ?? "",
    }),
    (input, requestId) =>
      editFaq(gate.proof!, gate.capabilities, input.id, input.version, input.content, {
        reason: input.reason,
        requestId,
      }),
  );
}

/** Confirms, from the FAQ's page, that an FAQ marked for review is still right. */
export async function confirmFaqAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("confirmFaq");
  const gate = await requireHrAction({
    freshWithin: freshFaqChanges.confirmFaq,
    returnTo: faqPage(form),
  });
  if (gate.response) {
    return refused("confirmFaq", toGateResult(gate.response, faqPage(form)));
  }
  return run(
    "confirmFaq",
    form,
    (values) => ({
      id: recordId(values),
      version: positive(values, "version", "This is not a record version."),
    }),
    (input, requestId) =>
      confirmFaq(gate.proof!, gate.capabilities, input.id, input.version, { requestId }),
  );
}

export async function restoreFaqAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("restoreFaq");
  const gate = await requireHrAction({
    freshWithin: freshFaqChanges.restoreFaq,
    returnTo: historyPage(form),
  });
  if (gate.response) {
    return refused("restoreFaq", toGateResult(gate.response, historyPage(form)));
  }
  return run(
    "restoreFaq",
    form,
    (values) => ({
      id: recordId(values),
      version: positive(values, "version", "This is not a record version."),
      number: positive(values, "number", "This is not a version number."),
      reason: values.reason ?? "",
    }),
    (input, requestId) =>
      restoreFaq(gate.proof!, gate.capabilities, input.id, input.version, input.number, {
        reason: input.reason,
        requestId,
      }),
  );
}

/** The FAQ's merge page, where a merge is made from. */
function mergePage(form: FormData): string {
  const id = validId(form);
  return safeReturnTo(id ? `/admin/faq/${id}/merge` : "/admin/faq", "/admin/faq");
}

/** The FAQ's split page, where a split is made from. */
function splitPage(form: FormData): string {
  const id = validId(form);
  return safeReturnTo(id ? `/admin/faq/${id}/split` : "/admin/faq", "/admin/faq");
}

/** Merges this FAQ into the one chosen, which survives; members are taken to the survivor. */
export async function mergeFaqAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("mergeFaq");
  const gate = await requireHrAction({
    freshWithin: freshFaqChanges.mergeFaq,
    returnTo: mergePage(form),
  });
  if (gate.response) {
    return refused("mergeFaq", toGateResult(gate.response, mergePage(form)));
  }
  return run(
    "mergeFaq",
    form,
    (values) => {
      const into = values.into ?? "";
      if (!objectIdPattern.test(into)) throw new FieldError("into", "Choose the FAQ to keep.");
      return {
        id: recordId(values),
        version: positive(values, "version", "This is not a record version."),
        into,
        intoVersion: positive(values, "intoVersion", "This is not a record version."),
        reason: values.reason ?? "",
      };
    },
    async (input, requestId) => {
      const done = await mergeFaq(
        gate.proof!,
        gate.capabilities,
        input.id,
        input.version,
        input.into,
        input.intoVersion,
        { reason: input.reason, requestId },
      );
      return { version: done.version, number: done.number, faqId: done.survivorId };
    },
  );
}

/** Moves the chosen phrasings of this FAQ to a new FAQ. */
export async function splitFaqAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("splitFaq");
  const gate = await requireHrAction({
    freshWithin: freshFaqChanges.splitFaq,
    returnTo: splitPage(form),
  });
  if (gate.response) {
    return refused("splitFaq", toGateResult(gate.response, splitPage(form)));
  }
  return run(
    "splitFaq",
    form,
    (values) => ({
      id: recordId(values),
      version: positive(values, "version", "This is not a record version."),
      content: contentOf(values),
      reason: values.reason ?? "",
    }),
    async (input, requestId) => {
      const done = await splitFaq(
        gate.proof!,
        gate.capabilities,
        input.id,
        input.version,
        input.content,
        { reason: input.reason, requestId },
      );
      return { version: done.version, number: done.number, faqId: done.faqId };
    },
  );
}

/** The group's answer page from the form's group id, or the inbox; nothing is said about the id. */
function groupPage(form: FormData): string {
  const id = form.get("groupId");
  return safeReturnTo(
    typeof id === "string" && groupIdPattern.test(id)
      ? `/admin/questions/${id}/answer`
      : "/admin/inbox",
    "/admin/inbox",
  );
}

/**
 * Answers an open question group with a new FAQ, or with a new version of an existing one at the
 * version the editor opened, in one step: the group is resolved and the askers who can open the
 * FAQ are told. When the FAQ changed meanwhile, the refusal says which version is current; the
 * editor moves to it only when HR asks, so another member's edit is never overwritten unseen.
 */
export async function answerGroupAction(_previous: Previous, form: FormData) {
  if (!(await sameOriginAction())) return crossSite("answerGroup");
  const gate = await requireHrAction({ freshWithin: freshGroupAnswer, returnTo: groupPage(form) });
  if (gate.response) {
    return refused("answerGroup", toGateResult(gate.response, groupPage(form)));
  }
  let editing: string | null = null;
  const result = await run(
    "answerGroup",
    form,
    (values) => {
      const groupId = values.groupId ?? "";
      if (!groupIdPattern.test(groupId)) {
        throw new FieldError("groupId", "This is not a question group.");
      }
      const faq = contentOf(values);
      if (values.id === undefined) return { groupId, answer: { faq } };
      editing = recordId(values);
      return {
        groupId,
        answer: {
          faqId: editing,
          version: positive(values, "version", "This is not a record version."),
          faq,
          reason: values.reason ?? "",
        },
      };
    },
    async (input, requestId) => {
      const done = await answerGroup(gate.proof!, gate.capabilities, input.groupId, input.answer, {
        requestId,
      });
      revalidatePath("/admin/inbox");
      return { version: done.version, number: done.number, faqId: done.faqId, reach: done.reach };
    },
  );
  if (result.kind === "conflict" && editing !== null) {
    const current = await getFaqForEdit(gate.capabilities, editing).catch(() => null);
    if (current && current.status !== "merged") {
      return { ...result, latestVersion: current.version };
    }
  }
  return result;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
