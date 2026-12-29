"use client";

import { useRouter } from "next/navigation";
import { useActionState, useEffect, useId, useState, type ReactNode } from "react";

import styles from "@/components/forms/forms.module.css";

import { noteNotice, refreshAfter, resultWords } from "./labels";
import { noteLimit, type DecisionResult } from "./results";

type Action = (previous: DecisionResult | null, form: FormData) => Promise<DecisionResult>;
type Binding = { id: string; version: number; stepIndex: number; stepKind: "manager" | "hr" };

/*
 * The decision forms. Each posts the binding, the request as its page showed it, in hidden fields.
 * The note or reason is held in state, so a refused post keeps what was typed (React resets a
 * form's uncontrolled fields after its action). A stale binding (changed, already decided) or a
 * request that is gone (not found) reads the page again, so it shows the request as it now is;
 * success returns to the queue. The page keeps each form mounted, with `open` false once its
 * action is no longer offered, so the explanation stays after that read and the fields go.
 */

function useOutcome(result: DecisionResult | null, done: string) {
  const router = useRouter();
  useEffect(() => {
    if (result?.kind === "ok") router.replace(done);
    else if (result && refreshAfter.has(result.kind)) router.refresh();
  }, [result, done, router]);
}

/** The message a refused post shows, with the one link that helps. */
export function DecisionResultMessage({
  result,
  page,
  field,
}: {
  result: DecisionResult | null;
  page: string;
  field: string;
}) {
  if (!result || result.kind === "ok") return null;
  if (result.kind === "invalid" && result.field === field) return null;
  const back = encodeURIComponent(page);
  const link =
    result.kind === "signed-out" ? (
      <a href={`/login?next=${back}`}>Sign in</a>
    ) : result.kind === "second-factor" ? (
      <a href={`/auth/two-factor?returnTo=${back}`}>Enter a code</a>
    ) : result.kind === "reauthenticate" ? (
      <a href={result.to}>Confirm with a code</a>
    ) : null;
  return (
    <div role="alert" className={styles.message}>
      <p>{result.kind === "invalid" ? result.message : resultWords[result.kind]}</p>
      {link ? <p>{link}</p> : null}
    </div>
  );
}

function Hidden({ binding }: { binding: Binding }) {
  return (
    <>
      <input type="hidden" name="id" value={binding.id} />
      <input type="hidden" name="version" value={String(binding.version)} />
      <input type="hidden" name="stepIndex" value={String(binding.stepIndex)} />
      <input type="hidden" name="stepKind" value={binding.stepKind} />
    </>
  );
}

/**
 * A form's section: its heading, the message of its last post, and the form while it is offered.
 * Nothing at all once it isn't offered and there is nothing to explain.
 */
function Panel({
  heading,
  result,
  page,
  field,
  open,
  children,
}: {
  heading: string;
  result: DecisionResult | null;
  page: string;
  field: "note" | "reason";
  open: boolean;
  children: ReactNode;
}) {
  const id = useId();
  if (!open && (!result || result.kind === "ok")) return null;
  return (
    <section aria-labelledby={id}>
      <h2 id={id}>{heading}</h2>
      <DecisionResultMessage result={result} page={page} field={open ? field : ""} />
      {open ? children : null}
    </section>
  );
}

/** A text field for a note or reason, with the notice that the employee reads it. */
function NoteField({
  name,
  label,
  value,
  onChange,
  result,
}: {
  name: "note" | "reason";
  label: string;
  value: string;
  onChange: (value: string) => void;
  result: DecisionResult | null;
}) {
  const id = useId();
  const error = result?.kind === "invalid" && result.field === name ? result.message : null;
  return (
    <div className={styles.field}>
      <label htmlFor={`${id}-field`}>{label}</label>
      <textarea
        id={`${id}-field`}
        name={name}
        rows={3}
        maxLength={noteLimit}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-describedby={error ? `${id}-notice ${id}-error` : `${id}-notice`}
        aria-invalid={error ? true : undefined}
      />
      <span id={`${id}-notice`} className={styles.help}>
        {noteNotice}
      </span>
      {error ? (
        <span id={`${id}-error`} className={styles.error}>
          {error}
        </span>
      ) : null}
    </div>
  );
}

type FormProps = {
  action: Action;
  /** The request as the page shows it; null once it has ended. */
  binding: Binding | null;
  /** Whether the page offers this action now. */
  open: boolean;
  heading: string;
  page: string;
  done: string;
};

/** Approves or rejects the step the page shows. A rejection needs a reason. */
export function DecisionForm({ action, binding, open, heading, page, done }: FormProps) {
  const [result, submit, pending] = useActionState(action, null);
  const [note, setNote] = useState("");
  useOutcome(result, done);
  return (
    <Panel heading={heading} result={result} page={page} field="note" open={open && !!binding}>
      <form action={submit} className={styles.form} data-action="decide">
        {binding ? <Hidden binding={binding} /> : null}
        <NoteField
          name="note"
          label="Note (needed to reject)"
          value={note}
          onChange={setNote}
          result={result}
        />
        <div className={styles.actions}>
          <button type="submit" name="outcome" value="approved" disabled={pending}>
            Approve
          </button>
          <button type="submit" name="outcome" value="rejected" disabled={pending}>
            Reject
          </button>
        </div>
      </form>
    </Panel>
  );
}

/** HR moves on a manager step nobody can decide, or closes the request, with a reason. */
export function ReasonForm({
  label,
  submitLabel,
  kind,
  ...props
}: FormProps & { label: string; submitLabel: string; kind: "skip" | "close" }) {
  const { action, binding, open, heading, page, done } = props;
  const [result, submit, pending] = useActionState(action, null);
  const [reason, setReason] = useState("");
  useOutcome(result, done);
  return (
    <Panel heading={heading} result={result} page={page} field="reason" open={open && !!binding}>
      <form action={submit} className={styles.form} data-action={kind}>
        {binding ? <Hidden binding={binding} /> : null}
        <NoteField
          name="reason"
          label={label}
          value={reason}
          onChange={setReason}
          result={result}
        />
        <div className={styles.actions}>
          <button type="submit" disabled={pending}>
            {submitLabel}
          </button>
        </div>
      </form>
    </Panel>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
