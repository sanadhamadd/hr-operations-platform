"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import type { ActionName, ActionResult } from "@/app/admin/people/action-results";
import { FormResult } from "@/components/people/forms/form-result";
import styles from "@/components/people/forms/forms.module.css";
import type { FieldSpec, FormAction } from "@/components/people/forms/person-form";

/** The results whose runbook text needs the request id, so the command line can finish the job. */
const withRequestId = new Set<ActionResult["kind"]>([
  "account_pending",
  "ban_pending",
  "auth_failed",
]);

export const freshNotice = (seconds: number) =>
  `This change needs a code from your authenticator entered within the last ${
    seconds >= 120 ? `${seconds / 60} minutes` : `${seconds} seconds`
  }. If yours is older, you are asked for one, then submit again.`;

/**
 * One sensitive change's form: an access, role or employment change. It says up front that a
 * recent code is needed, and a change that ends access or employment keeps its button disabled
 * until the member ticks the box that names what happens. The box has no name, so it is never sent:
 * the action reads only its own fields. A saved change reloads this page, which says "Saved." once.
 */
export function FreshForm({
  action,
  name,
  hidden,
  fields = [],
  submitLabel,
  page,
  freshSeconds,
  confirm,
  reassignHref,
}: {
  action: FormAction;
  /** The action's name in actionFields; the components test checks the rendered fields against it. */
  name: ActionName;
  hidden: Record<string, string>;
  fields?: readonly FieldSpec[];
  submitLabel: string;
  page: string;
  freshSeconds: number;
  /** The words of the confirmation box, for a change that ends access or employment. */
  confirm?: string;
  /** Where to choose who the person's reports move to, when the service asks for it. */
  reassignHref?: string;
}) {
  const [result, submit, pending] = useActionState(action, null);
  const [values, setValues] = useState(() =>
    Object.fromEntries(fields.map((field) => [field.name, field.initial])),
  );
  const [confirmed, setConfirmed] = useState(!confirm);
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const invalidField = result?.kind === "invalid" ? result.field : undefined;

  useEffect(() => {
    if (result?.kind === "ok") router.replace(`${page.split("?")[0]}?saved=1`);
  }, [result, page, router]);

  useEffect(() => {
    if (!invalidField) return;
    formRef.current?.querySelector<HTMLElement>(`[name="${invalidField}"]`)?.focus();
  }, [invalidField, result]);

  return (
    <form ref={formRef} action={submit} className={styles.form} data-action={name}>
      <p>{freshNotice(freshSeconds)}</p>
      <FormResult result={result} page={page} fields={fields.map((field) => field.name)} />
      {result && withRequestId.has(result.kind) && "requestId" in result ? (
        <p>
          Request id: <code>{result.requestId}</code>
        </p>
      ) : null}
      {result?.kind === "needs_reassignment" && reassignHref ? (
        <p>
          <a href={reassignHref}>Choose who their reports move to</a>
        </p>
      ) : null}
      {Object.entries(hidden).map(([field, value]) => (
        <input key={field} type="hidden" name={field} value={value} />
      ))}
      {fields.map((field) => {
        const id = `${name}-${field.name}`;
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
            <label htmlFor={id}>{field.label}</label>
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
              <input {...common} type={field.kind} />
            )}
            {error ? (
              <p id={`${id}-error`} role="alert" className={styles.error}>
                {error.message}
              </p>
            ) : null}
          </div>
        );
      })}
      {confirm ? (
        <label>
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
          />{" "}
          {confirm}
        </label>
      ) : null}
      <div className={styles.actions}>
        <button type="submit" disabled={pending || !confirmed}>
          {pending ? "Saving…" : submitLabel}
        </button>
      </div>
    </form>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
