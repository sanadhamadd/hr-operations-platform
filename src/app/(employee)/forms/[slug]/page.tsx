import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { FormFiller } from "@/components/forms/form-filler";
import styles from "@/components/forms/forms.module.css";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { PageHeader } from "@/components/ui/page-header";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { getForm } from "@/lib/data/access/forms";
import { myDraft } from "@/lib/data/access/request-changes";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { discardDraftAction, saveDraftAction } from "../actions";

export const metadata: Metadata = { title: "Fill in a form" };

/*
 * One form, with the member's draft of it if they have one. A form the member may not open is
 * not found, the same as one that doesn't exist. A draft saved on an older version of the form is
 * shown on the current one, with a banner: the member reviews it and saves or submits again.
 */
export default async function FormPage({ params }: PageProps<"/forms/[slug]">) {
  const { capabilities } = await requireEmployeeAccess();
  const { slug } = await params;
  const form = await orUnavailable(getForm(capabilities, slug));
  if (form === unavailable) return <ReadUnavailable title="Fill in a form" />;
  if (!form) notFound();
  // An empty form here could be saved over the member's draft, so the whole page waits.
  const draft = await orUnavailable(myDraft(capabilities, form.formId));
  if (draft === unavailable) return <ReadUnavailable title={form.title} />;

  return (
    <>
      <PageHeader title={form.title} description={form.description} />
      {draft?.needsReview ? (
        <p role="status" className={styles.notice}>
          This form has changed since you saved your draft. Check your answers below against the new
          version, then save or submit again. Answers to questions that were removed are not kept.
        </p>
      ) : null}
      <p className={styles.meta}>
        {form.chain[0] === "manager"
          ? "Once submitted, this goes to your manager and then to HR."
          : "Once submitted, this goes to HR."}
      </p>
      <FormFiller
        formId={form.formId}
        slug={form.slug}
        formVersionId={form.versionId}
        fields={form.fields}
        values={draft?.values ?? {}}
        draft={draft ? { version: draft.version } : null}
        action={saveDraftAction}
        discardAction={discardDraftAction}
      />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
