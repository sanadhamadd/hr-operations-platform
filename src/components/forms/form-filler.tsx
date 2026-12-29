"use client";

import { useActionState, useState } from "react";

import type { Answers, Field } from "@/lib/forms/fields";

import { discardUnknownWords } from "./discard-draft";
import { answerName, postedAnswers, problemWords } from "./posted";
import type { DraftResult, DraftState } from "./types";
import styles from "./forms.module.css";

type Action = (previous: DraftResult | null, form: FormData) => Promise<DraftResult>;

/** The two buttons' answers as last rendered, and which of them changed last. */
type Seen = {
  saved: DraftResult | null;
  discarded: DraftResult | null;
  last: "save" | "discard" | null;
};

const resultWords: Partial<Record<DraftResult["kind"], string>> = {
  conflict: "This draft changed in another window. Reload the page to see the latest answers.",
  form_changed: "This form has just changed. Reload the page to review your answers on it.",
  not_found: "This form isn't available to you any more.",
  rate_limited: "You've reached today's limit. Your answers are kept; try again tomorrow.",
  busy: "Many changes are being made at once. Try again in a moment.",
  unavailable: "Your answers may not have been saved. They're still here: try again in a moment.",
  unconfirmed:
    "Your answers are saved, but your request may not have been sent. Check your requests before you send it again.",
  forbidden: "This page was opened from another site. Reload it and try again.",
};

/** The text a field starts with: the answer last posted, or the saved one. */
function savedText(value: Answers[string] | undefined): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function FieldInput({ field, value }: { field: Field; value: Answers[string] | undefined }) {
  const id = `field-${field.key}`;
  switch (field.type) {
    case "longText":
      return (
        <textarea
          id={id}
          name={answerName(field.key)}
          maxLength={field.maxLength}
          defaultValue={savedText(value)}
          rows={5}
        />
      );
    case "date":
      return (
        <input id={id} name={answerName(field.key)} type="date" defaultValue={savedText(value)} />
      );
    case "dateRange": {
      const range = typeof value === "object" && value !== null ? value : null;
      return (
        <span className={styles.range}>
          <input
            id={id}
            name={`${answerName(field.key)}.start`}
            type="date"
            aria-label={`${field.label}: first day`}
            defaultValue={range?.start ?? ""}
          />
          <span aria-hidden="true">to</span>
          <input
            name={`${answerName(field.key)}.end`}
            type="date"
            aria-label={`${field.label}: last day`}
            defaultValue={range?.end ?? ""}
          />
        </span>
      );
    }
    case "integer":
      return (
        <input
          id={id}
          name={answerName(field.key)}
          type="number"
          inputMode="numeric"
          min={field.min}
          max={field.max}
          step={1}
          defaultValue={savedText(value)}
        />
      );
    case "choice":
      return (
        <select id={id} name={answerName(field.key)} defaultValue={savedText(value)}>
          <option value="">Choose…</option>
          {field.options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      );
    case "checkbox":
      return (
        <input
          id={id}
          name={answerName(field.key)}
          type="checkbox"
          defaultChecked={value === true}
        />
      );
    default:
      return (
        <input
          id={id}
          name={answerName(field.key)}
          type="text"
          maxLength={field.maxLength}
          defaultValue={savedText(value)}
        />
      );
  }
}

/** A short fingerprint of the answers shown, to key the fields on. */
function fingerprint(version: number | undefined, answers: Answers): string {
  let hash = 0x811c9dc5;
  for (const char of JSON.stringify(answers)) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
  }
  return `${version ?? 0}-${hash.toString(36)}`;
}

/**
 * Carries what a refusal doesn't say forward from the result before it. A refused save leaves the
 * draft where the last good save put it, so its version stays the one the next save posts; and
 * the answers stay the ones just posted, read here from the post when the action could not.
 */
function carryForward(
  previous: DraftResult | null,
  next: DraftResult,
  posted: Answers,
): DraftResult {
  const draft =
    ("draft" in next && next.draft) || (previous && "draft" in previous && previous.draft);
  const values = ("values" in next && next.values) || posted;
  return { ...next, ...(draft ? { draft } : {}), values } as DraftResult;
}

/**
 * One form to fill in, save, submit or discard. Saving keeps a draft for 30 days; submitting saves
 * first, then submits what was saved, so what is sent is always what the member last saw. Every
 * button posts the draft version the page last saw, so a change from another window is a
 * conflict rather than lost.
 */
export function FormFiller({
  formId,
  slug,
  formVersionId,
  fields,
  values,
  draft,
  action,
  discardAction,
}: {
  formId: string;
  slug: string;
  formVersionId: string;
  fields: readonly Field[];
  values: Answers;
  draft: DraftState | null;
  action: Action;
  discardAction: Action;
}) {
  const [saved, run, saving] = useActionState(
    async (previous: DraftResult | null, form: FormData) =>
      carryForward(
        previous,
        await action(previous, form),
        postedAnswers(fields, form).values as Answers,
      ),
    null,
  );
  // The discard action is passed as it is, so before the page's scripts load its button still posts
  // the form to the server. A discard redirects when it succeeds.
  const [discarded, discard, discarding] = useActionState(discardAction, null);
  // The answer to whatever the member did last is shown: each answer is a new object, so the one
  // that changed since the last render is the newer. Both buttons are disabled while either is
  // pending, so the two never change in one render.
  const [seen, setSeen] = useState<Seen>({
    saved,
    discarded,
    last: discarded ? "discard" : saved ? "save" : null,
  });
  let last = seen.last;
  if (seen.saved !== saved || seen.discarded !== discarded) {
    last = seen.discarded !== discarded ? "discard" : "save";
    setSeen({ saved, discarded, last });
  }
  const discardedLast = last === "discard" ? discarded : null;
  const result = discardedLast ?? saved;
  const pending = saving || discarding;
  const current = (saved && "draft" in saved && saved.draft) || draft;
  const problems = result?.kind === "invalid" ? result.problems : {};
  const halfRanges = result && "halfRanges" in result ? (result.halfRanges ?? []) : [];
  // A cut-off discard leaves the draft's removal unknown, not whether answers were saved.
  const message =
    discardedLast?.kind === "unavailable"
      ? discardUnknownWords
      : result
        ? resultWords[result.kind]
        : undefined;
  // What the member last posted wins over the page's saved answers, which are a load behind.
  const shown = (saved && "values" in saved && saved.values) || values;
  // React resets a form once its action ends, to each field's default. A new version or new
  // answers remount the fields, so their defaults are the answers just posted, never stale ones.
  const generation = fingerprint(current ? current.version : undefined, shown);

  return (
    <form action={run} className={styles.form} noValidate>
      <input type="hidden" name="formId" value={formId} />
      <input type="hidden" name="slug" value={slug} />
      <input type="hidden" name="formVersionId" value={formVersionId} />
      <input type="hidden" name="version" value={current ? String(current.version) : ""} />

      {message ? (
        <p role="alert" className={styles.message}>
          {message}
        </p>
      ) : null}
      {result?.kind === "saved" ? (
        <p role="status" className={styles.status}>
          Draft saved. It is kept for 30 days after your last save.
        </p>
      ) : null}

      <div key={generation} className={styles.fields}>
        {fields.map((field) => {
          const problem = problems[field.key];
          const half = halfRanges.includes(field.key);
          const help = field.help ? `help-${field.key}` : undefined;
          const error = problem || half ? `error-${field.key}` : undefined;
          return (
            <div key={field.key} className={styles.field}>
              <label htmlFor={`field-${field.key}`}>
                {field.label}
                {field.required ? <span className={styles.required}> (required)</span> : null}
              </label>
              {field.help ? (
                <p id={help} className={styles.help}>
                  {field.help}
                </p>
              ) : null}
              <div aria-describedby={[help, error].filter(Boolean).join(" ") || undefined}>
                <FieldInput field={field} value={shown[field.key]} />
              </div>
              {half ? (
                <p id={error} className={styles.error}>
                  These dates were not saved: a draft keeps a range only with both days. Fill in
                  both.
                </p>
              ) : problem ? (
                <p id={error} className={styles.error}>
                  {problemWords[problem]}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>

      {problems[""] ? (
        <p role="alert" className={styles.message}>
          {problemWords[problems[""]]}
        </p>
      ) : null}

      <div className={styles.actions}>
        <button type="submit" name="intent" value="save" disabled={pending}>
          Save draft
        </button>
        <button type="submit" name="intent" value="submit" disabled={pending}>
          Submit
        </button>
        {current ? (
          <button type="submit" formAction={discard} disabled={pending}>
            Discard draft
          </button>
        ) : null}
      </div>
    </form>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
