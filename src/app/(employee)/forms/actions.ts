"use server";

import { randomUUID } from "node:crypto";

import { redirect } from "next/navigation";

import { postedAnswers, type Posted } from "@/components/forms/posted";
import type { DraftResult, DraftState } from "@/components/forms/types";
import type { Answers } from "@/lib/forms/fields";
import { sameOriginAction } from "@/lib/auth/request-origin";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { getForm } from "@/lib/data/access/forms";
import {
  discardDraft,
  myDraft,
  RequestChangeRefused,
  saveDraft,
  submitDraft,
} from "@/lib/data/access/request-changes";

/*
 * A member's draft of a form: save it, discard it, or save and submit it. Each action, in this
 * order: refuses a post from another site, asks the session for an active member, and only then
 * reads its form. The form version is read again for the viewer, so a post can only answer the
 * fields of a form the viewer may open, by their keys; the request service checks everything again
 * in its transaction. What is returned is built here key by key. It never includes the submit key,
 * and the only answers it carries are the member's own, as they posted them, so the form can show
 * them again.
 */

/** Logs that an action failed, by the error's name alone: never an answer. */
const failed = (action: string, error: unknown) =>
  console.error(`The ${action} failed: ${error instanceof Error ? error.name : "unknown error"}.`);

const versionOf = (value: FormDataEntryValue | null): number | null => {
  const number = typeof value === "string" && /^[1-9]\d{0,8}$/.test(value) ? Number(value) : null;
  return number;
};

function refusal(error: unknown, action: string): DraftResult {
  if (error instanceof RequestChangeRefused) {
    switch (error.code) {
      case "invalid_input":
        return { kind: "invalid", problems: { ...(error.problems ?? {}) } };
      case "conflict":
      case "form_changed":
      case "not_found":
      case "rate_limited":
      case "busy":
      case "unavailable":
        return { kind: error.code };
      case "not_authorized":
        return { kind: "not_found" };
    }
  }
  failed(action, error);
  return { kind: "unavailable" };
}

/** Saves the draft, or with intent "submit", saves it and then submits what was saved. */
export async function saveDraftAction(_previous: unknown, form: FormData): Promise<DraftResult> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  const { capabilities } = await requireEmployeeAccess();
  let draft: DraftState;
  let formId: string;
  let submitKey: string | undefined;
  let posted: Posted | undefined;
  // The member's own answers as posted, returned with every result once read.
  const values = () => (posted ? { values: posted.values as Answers } : {});
  try {
    const opened = await getForm(capabilities, form.get("slug"));
    if (!opened) return { kind: "not_found" };
    // A stale form's answers are left to the page, which reads them with the fields it shows.
    if (form.get("formVersionId") !== opened.versionId) return { kind: "form_changed" };
    posted = postedAnswers(opened.fields, form);
    formId = opened.formId;
    const saved = await saveDraft(capabilities, {
      formId,
      formVersionId: opened.versionId,
      values: posted.values,
      version: versionOf(form.get("version")),
    });
    draft = { version: saved.version };
    submitKey = saved.submitKey;
  } catch (error) {
    const refused = refusal(error, "draft save");
    return { ...refused, ...values() } as DraftResult;
  }
  const { halfRanges } = posted;
  if (form.get("intent") !== "submit") {
    return { kind: "saved", draft, halfRanges, values: posted.values as Answers };
  }

  let requestId: string;
  try {
    // A save that creates the draft returns its key; a later save doesn't, so it is read back.
    submitKey ??= (await myDraft(capabilities, formId))?.submitKey;
    if (!submitKey) return { kind: "form_changed", draft, ...values() };
    ({ requestId } = await submitDraft(
      capabilities,
      { formId, submitKey, version: draft.version },
      { requestId: randomUUID() },
    ));
  } catch (error) {
    const refused = refusal(error, "submit");
    if (refused.kind === "invalid") return { ...refused, draft, halfRanges, ...values() };
    // The save went through, but a submit cut off by an outage may have gone through too: the
    // page says so rather than that it failed. Trying again from this page sends no second request.
    const kind = refused.kind === "unavailable" ? "unconfirmed" : refused.kind;
    return { ...refused, kind, draft, ...values() } as DraftResult;
  }
  // Outside the try: a redirect ends the action by throwing.
  redirect(`/requests/${requestId}`);
}

/** Discards the member's draft of a form, usable or not: their answers are theirs to remove. */
export async function discardDraftAction(_previous: unknown, form: FormData): Promise<DraftResult> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  const { capabilities } = await requireEmployeeAccess();
  const version = versionOf(form.get("version"));
  const formId = form.get("formId");
  if (version === null || typeof formId !== "string") return { kind: "not_found" };
  try {
    await discardDraft(capabilities, formId, version);
  } catch (error) {
    return refusal(error, "draft discard");
  }
  redirect("/forms");
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
