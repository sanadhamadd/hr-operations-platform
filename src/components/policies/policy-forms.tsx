"use client";

import { useActionState, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import {
  createPolicyAction,
  discardPolicyDraftAction,
  publishPolicyAction,
  savePolicyDraftAction,
  type PolicyActionResult,
} from "@/app/admin/policies/actions";

import styles from "./policies.module.css";
import { PolicyResult } from "./policy-result";

/*
 * The policy forms. Each posts exactly the fields its action reads; the action and the content
 * service decide everything else. Inputs are controlled, so a refused change keeps the entries.
 * A saved change replaces the page, which says what happened once.
 */

type Action = (previous: PolicyActionResult | null, form: FormData) => Promise<PolicyActionResult>;

const policyPage = (id: string) => `/admin/policies/${id}`;

/** Goes to `to` once the action reports success. */
function useDone(result: PolicyActionResult | null, to: (result: PolicyActionResult) => string) {
  const router = useRouter();
  useEffect(() => {
    if (result?.kind === "ok") router.replace(to(result));
    // `to` is rebuilt each render; the result alone decides when to move.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result, router]);
}

export function NewPolicyForm() {
  const [result, submit, pending] = useActionState(createPolicyAction as Action, null);
  const [slug, setSlug] = useState("");
  const [title, setTitle] = useState("");
  useDone(result, (done) =>
    done.kind === "ok" && done.policyId
      ? `${policyPage(done.policyId)}?saved=1`
      : "/admin/policies",
  );
  return (
    <form action={submit} className={styles.form} data-action="createPolicy">
      <PolicyResult result={result} page="/admin/policies/new" />
      <div className={styles.field}>
        <label htmlFor="policy-title">Title</label>
        <input
          id="policy-title"
          name="title"
          required
          maxLength={200}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
      </div>
      <div className={styles.field}>
        <label htmlFor="policy-slug">Address</label>
        <input
          id="policy-slug"
          name="slug"
          required
          minLength={3}
          maxLength={80}
          pattern="[a-z0-9]+(-[a-z0-9]+)*"
          aria-describedby="policy-slug-help"
          value={slug}
          onChange={(event) => setSlug(event.target.value)}
        />
        <p id="policy-slug-help">Lowercase letters, digits and single hyphens. It never changes.</p>
      </div>
      <div className={styles.actions}>
        <button type="submit" disabled={pending}>
          {pending ? "Creating…" : "Create policy"}
        </button>
        <Link href="/admin/policies" prefetch={false}>
          Cancel
        </Link>
      </div>
    </form>
  );
}

export type EditableSection = { sectionId?: string; heading: string; body: string };
export type Row = EditableSection & { key: number };

/** The rows with the one at `index` moved one place up (-1) or down (1); unchanged at an end. */
export function moveRow(rows: readonly Row[], index: number, by: -1 | 1): Row[] {
  const target = index + by;
  if (index < 0 || index >= rows.length || target < 0 || target >= rows.length) return [...rows];
  const next = [...rows];
  const [row] = next.splice(index, 1);
  next.splice(target, 0, row);
  return next;
}

/** The sections field the draft action reads: each section's id when it has one, in order. */
export function sectionsField(rows: readonly Row[]): string {
  return JSON.stringify(
    rows.map(({ sectionId, heading, body }) =>
      sectionId ? { sectionId, heading, body } : { heading, body },
    ),
  );
}

/**
 * The draft editor: the title and an ordered list of sections, each added, removed or moved here.
 * The sections are posted as one JSON field; the section inputs have no names of their own, so the
 * form posts only the fields the action reads. A section keeps its id, so links to it survive.
 */
export function DraftEditor({
  id,
  version,
  title: initialTitle,
  sections: initialSections,
  submitLabel,
}: {
  id: string;
  version: number;
  title: string;
  sections: readonly EditableSection[];
  submitLabel: string;
}) {
  const [result, submit, pending] = useActionState(savePolicyDraftAction as Action, null);
  const [title, setTitle] = useState(initialTitle);
  const [nextKey, setNextKey] = useState(initialSections.length);
  const [rows, setRows] = useState<Row[]>(() =>
    initialSections.map((section, key) => ({ ...section, key })),
  );
  useDone(result, () => `${policyPage(id)}?saved=1`);

  const update = (key: number, change: Partial<EditableSection>) =>
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...change } : row)));
  const move = (index: number, by: -1 | 1) => setRows((current) => moveRow(current, index, by));
  const add = () => {
    setRows((current) => [...current, { key: nextKey, heading: "", body: "" }]);
    setNextKey((key) => key + 1);
  };
  const posted = sectionsField(rows);

  return (
    <form action={submit} className={styles.form} data-action="savePolicyDraft">
      <PolicyResult result={result} page={policyPage(id)} />
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="version" value={String(version)} />
      <input type="hidden" name="sections" value={posted} />
      <div className={styles.field}>
        <label htmlFor="draft-title">Title</label>
        <input
          id="draft-title"
          name="title"
          required
          maxLength={200}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
      </div>
      {rows.map((row, index) => (
        <fieldset key={row.key} className={styles.section}>
          <legend>Section {index + 1}</legend>
          <div className={styles.field}>
            <label htmlFor={`heading-${row.key}`}>Heading</label>
            <input
              id={`heading-${row.key}`}
              required
              maxLength={200}
              value={row.heading}
              onChange={(event) => update(row.key, { heading: event.target.value })}
            />
          </div>
          <div className={styles.field}>
            <label htmlFor={`body-${row.key}`}>Text</label>
            <textarea
              id={`body-${row.key}`}
              required
              maxLength={20000}
              value={row.body}
              onChange={(event) => update(row.key, { body: event.target.value })}
            />
          </div>
          <div className={styles.sectionTools}>
            <button
              type="button"
              disabled={index === 0}
              onClick={() => move(index, -1)}
              aria-label={`Move section ${index + 1} up`}
            >
              Move up
            </button>
            <button
              type="button"
              disabled={index === rows.length - 1}
              onClick={() => move(index, 1)}
              aria-label={`Move section ${index + 1} down`}
            >
              Move down
            </button>
            <button
              type="button"
              onClick={() => setRows((current) => current.filter((other) => other.key !== row.key))}
              aria-label={`Remove section ${index + 1}`}
            >
              Remove
            </button>
          </div>
        </fieldset>
      ))}
      <div className={styles.actions}>
        <button type="button" onClick={add} disabled={rows.length >= 100}>
          Add a section
        </button>
        <button type="submit" disabled={pending}>
          {pending ? "Saving…" : submitLabel}
        </button>
      </div>
    </form>
  );
}

export function PublishForm({ id, version }: { id: string; version: number }) {
  const [result, submit, pending] = useActionState(publishPolicyAction as Action, null);
  const [note, setNote] = useState("");
  useDone(result, () => `${policyPage(id)}?published=1`);
  return (
    <form action={submit} className={styles.form} data-action="publishPolicy">
      <PolicyResult result={result} page={policyPage(id)} />
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="version" value={String(version)} />
      <div className={styles.field}>
        <label htmlFor="change-note">What changed</label>
        <textarea
          id="change-note"
          name="changeNote"
          required
          maxLength={500}
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
      </div>
      <div className={styles.actions}>
        <button type="submit" disabled={pending}>
          {pending ? "Publishing…" : "Publish this draft"}
        </button>
      </div>
    </form>
  );
}

export function DiscardForm({ id, version }: { id: string; version: number }) {
  const [result, submit, pending] = useActionState(discardPolicyDraftAction as Action, null);
  useDone(result, () => `${policyPage(id)}?discarded=1`);
  return (
    <form action={submit} className={styles.form} data-action="discardPolicyDraft">
      <PolicyResult result={result} page={policyPage(id)} />
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="version" value={String(version)} />
      <div className={styles.actions}>
        <button type="submit" disabled={pending}>
          {pending ? "Discarding…" : "Discard draft"}
        </button>
      </div>
    </form>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
