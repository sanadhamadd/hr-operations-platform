"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import type { ActionName, ActionResult } from "@/app/admin/people/action-results";

import { FormResult } from "./form-result";
import styles from "./forms.module.css";

export type FieldSpec = {
  name: string;
  label: string;
  kind: "text" | "email" | "date" | "select";
  initial: string;
  options?: readonly { value: string; label: string }[];
  optional?: boolean;
};

export type FormAction = (previous: ActionResult | null, form: FormData) => Promise<ActionResult>;

/** The service's limit on a text field; the browser's check is help only, the server decides. */
const maxText = 240;

/**
 * One change's form. The inputs are controlled, so a refused submit keeps the entries for the
 * member to correct (React resets an uncontrolled form once its action ends). The button is
 * disabled while the change is sent, so one click makes one change. A saved change replaces the
 * page with the person's page, which says "Saved." once.
 */
export function PersonForm({
  action,
  name,
  hidden,
  fields,
  submitLabel,
  page,
  savedTo,
  cancelTo,
}: {
  action: FormAction;
  /** The action's name in actionFields; the forms test checks the rendered fields against it. */
  name: ActionName;
  hidden: Record<string, string>;
  fields: readonly FieldSpec[];
  submitLabel: string;
  page: string;
  /** Where a saved change goes; for a new person, the person id the action returns is used. */
  savedTo: string | ((personId: string) => string);
  cancelTo: string;
}) {
  const [result, submit, pending] = useActionState(action, null);
  const [values, setValues] = useState(() =>
    Object.fromEntries(fields.map((field) => [field.name, field.initial])),
  );
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const invalidField = result?.kind === "invalid" ? result.field : undefined;

  useEffect(() => {
    if (result?.kind === "ok") {
      const to =
        typeof savedTo === "string" ? savedTo : result.personId ? savedTo(result.personId) : page;
      router.replace(`${to}?saved=1`);
    }
  }, [result, savedTo, page, router]);

  useEffect(() => {
    if (!invalidField) return;
    formRef.current?.querySelector<HTMLElement>(`[name="${invalidField}"]`)?.focus();
  }, [invalidField, result]);

  return (
    <form ref={formRef} action={submit} className={styles.form} data-action={name}>
      <FormResult result={result} page={page} fields={fields.map((field) => field.name)} />
      {Object.entries(hidden).map(([field, value]) => (
        <input key={field} type="hidden" name={field} value={value} />
      ))}
      {fields.map((field) => {
        const id = `field-${field.name}`;
        const error = invalidField === field.name && result?.kind === "invalid" ? result : null;
        const common = {
          id,
          name: field.name,
          required: !field.optional,
          value: values[field.name],
          "aria-invalid": error ? true : undefined,
          "aria-describedby": error ? `${id}-error` : undefined,
          onChange: (event: { target: { value: string } }) =>
            setValues((current) => ({ ...current, [field.name]: event.target.value })),
        };
        return (
          <div key={field.name} className={styles.field}>
            <label htmlFor={id}>
              {field.label}
              {field.optional ? " (optional)" : ""}
            </label>
            {field.kind === "select" ? (
              <select {...common}>
                <option value="">Choose…</option>
                {field.options?.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            ) : (
              <input
                {...common}
                type={field.kind}
                maxLength={field.kind === "date" ? undefined : maxText}
              />
            )}
            {error ? (
              <p id={`${id}-error`} role="alert" className={styles.error}>
                {error.message}
              </p>
            ) : null}
          </div>
        );
      })}
      <div className={styles.actions}>
        <button type="submit" disabled={pending}>
          {pending ? "Saving…" : submitLabel}
        </button>
        <a href={cancelTo}>Cancel</a>
      </div>
    </form>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
