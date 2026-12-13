import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import styles from "@/components/policies/policies.module.css";
import {
  DiscardForm,
  DraftEditor,
  PublishForm,
  type EditableSection,
} from "@/components/policies/policy-forms";
import { formatWhen } from "@/components/policies/policy-list";
import { PublishImpact } from "@/components/policies/publish-impact";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { listFaqsFlaggedByPublish } from "@/lib/data/access/faqs";
import { getPolicyForEdit, getPublishedPolicy } from "@/lib/data/access/policies";

export const metadata: Metadata = { title: "Policy" };
export const dynamic = "force-dynamic";

const notices = {
  saved: "Saved.",
  published: "Published.",
  discarded: "Draft discarded.",
} as const;

export default async function PolicyPage({
  params,
  searchParams,
}: PageProps<"/admin/policies/[id]">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const query = await searchParams;
  const policy = await getPolicyForEdit(capabilities, id);
  if (!policy) notFound();
  const notice = (Object.keys(notices) as (keyof typeof notices)[]).find(
    (key) => query[key] === "1",
  );

  // With no draft, editing starts from the published text, keeping each section's id; the
  // published version is unchanged until the next publish.
  const published = policy.published ? await getPublishedPolicy(capabilities, policy.slug) : null;
  const start: { title: string; sections: EditableSection[] } = policy.draft ?? {
    title: published?.title ?? policy.title,
    sections: published?.sections ?? [],
  };
  // Before publishing, the FAQs the saved draft would mark for review.
  const impact = policy.draft ? await listFaqsFlaggedByPublish(capabilities, policy.id) : [];
  const headings = new Map(
    (published?.sections ?? []).map((section) => [section.sectionId, section.heading]),
  );

  return (
    <>
      {notice ? (
        <p role="status" className={styles.saved}>
          {notices[notice]}
        </p>
      ) : null}
      <PageHeader title={policy.title} description={`Found at /policies/${policy.slug}.`} />
      <div className={styles.panel}>
        <p>
          {policy.published
            ? `Version ${policy.published.number} published ${formatWhen(policy.published.publishedAt)}.`
            : "Not published yet."}{" "}
          <Link href={`/admin/policies/${policy.id}/history`} prefetch={false}>
            History
          </Link>
        </p>
        <section aria-labelledby="draft-heading">
          <h2 id="draft-heading">{policy.draft ? "Draft" : "Start a draft"}</h2>
          {policy.draft ? null : (
            <p>
              This is the published text. Saving it here starts a draft; readers keep seeing the
              published version until you publish again.
            </p>
          )}
          <DraftEditor
            key={policy.version}
            id={policy.id}
            version={policy.version}
            title={start.title}
            sections={start.sections}
            submitLabel={policy.draft ? "Save draft" : "Save as draft"}
          />
        </section>
        {policy.draft ? (
          <>
            <section aria-labelledby="publish-heading">
              <h2 id="publish-heading">Publish</h2>
              <p>
                Publishing makes this draft the version every member reads. It asks for a recent
                code.
              </p>
              <PublishImpact faqs={impact} headings={headings} />
              <PublishForm
                key={`publish-${policy.version}`}
                id={policy.id}
                version={policy.version}
              />
            </section>
            <section aria-labelledby="discard-heading">
              <h2 id="discard-heading">Discard</h2>
              <DiscardForm
                key={`discard-${policy.version}`}
                id={policy.id}
                version={policy.version}
              />
            </section>
          </>
        ) : null}
      </div>
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
