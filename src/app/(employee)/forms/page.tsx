import type { Metadata } from "next";
import Link from "next/link";

import { DiscardDraft } from "@/components/forms/discard-draft";
import styles from "@/components/forms/forms.module.css";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { PageHeader } from "@/components/ui/page-header";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { listForms } from "@/lib/data/access/forms";
import { myDrafts } from "@/lib/data/access/request-changes";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";
import { clashingTitles } from "@/lib/forms/titles";

import { discardDraftAction } from "./actions";

export const metadata: Metadata = { title: "Forms" };

/*
 * The forms the member may use, with a note on any they have a draft of. A draft of a form that
 * was retired or is no longer for them is listed apart: it can't be submitted, but its answers are
 * theirs, so it can always be discarded.
 */
export default async function FormsPage() {
  const { capabilities } = await requireEmployeeAccess();
  // The forms first: when they can't be read, nobody waits out the drafts' time limit as well.
  const forms = await orUnavailable(listForms(capabilities));
  if (forms === unavailable) return <ReadUnavailable title="Forms" />;
  // Without the drafts, the list would hide which forms have one, and invite starting again.
  const drafts = await orUnavailable(myDrafts(capabilities));
  if (drafts === unavailable) return <ReadUnavailable title="Forms" />;
  const drafted = new Set(drafts.filter((draft) => draft.usable).map((draft) => draft.slug));
  const stranded = drafts.filter((draft) => !draft.usable);
  // Two titles that read the same, in either list or across both, each show the form's short name.
  const clashes = clashingTitles(
    [...forms, ...stranded].map((entry) => ({ key: entry.slug, title: entry.title })),
  );

  return (
    <>
      <PageHeader
        title="Forms"
        description="Find the HR forms available to you and submit them online."
      />
      {forms.length === 0 ? (
        <p>There are no forms for you to fill in at the moment.</p>
      ) : (
        <ul className={styles.list}>
          {forms.map((form) => (
            <li key={form.slug}>
              <Link href={`/forms/${form.slug}`} prefetch={false}>
                {form.title}
              </Link>
              {clashes(form.title) ? (
                <span className={styles.meta}>Short name: {form.slug}</span>
              ) : null}
              {form.description ? <span className={styles.meta}>{form.description}</span> : null}
              {drafted.has(form.slug) ? (
                <span className={styles.meta}>You have a saved draft.</span>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {stranded.length > 0 ? (
        <section aria-labelledby="stranded-drafts">
          <h2 id="stranded-drafts">Drafts you can no longer submit</h2>
          <p>
            These forms were retired or are no longer available to you. Your saved answers are kept
            until they expire, or you can discard them now.
          </p>
          <ul className={styles.list}>
            {stranded.map((draft) => (
              <li key={draft.formId}>
                <span>{draft.title}</span>
                {clashes(draft.title) ? (
                  <span className={styles.meta}>Short name: {draft.slug}</span>
                ) : null}
                <span className={styles.meta}>Can&apos;t be submitted</span>
                <DiscardDraft
                  formId={draft.formId}
                  version={draft.version}
                  label={`Discard your draft of ${draft.title}${clashes(draft.title) ? ` (${draft.slug})` : ""}`}
                  action={discardDraftAction}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
