import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import styles from "@/components/faq/faq.module.css";
import { ConfirmReviewForm, FaqEditor } from "@/components/faq/faq-forms";
import { ReviewNotice } from "@/components/faq/faq-views";
import { statusWords } from "@/components/faq/labels";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { getFaqForEdit, listLinkableForms } from "@/lib/data/access/faqs";
import { listDepartments } from "@/lib/data/access/org";
import { getPublishedPolicy, listPublishedPolicies } from "@/lib/data/access/policies";

import { departmentOptions, firstValue, formOptions, linkedViews, sectionOptions } from "../shared";

export const metadata: Metadata = { title: "FAQ" };
export const dynamic = "force-dynamic";

export default async function FaqPage({ params, searchParams }: PageProps<"/admin/faq/[id]">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const saved = firstValue((await searchParams).saved) === "1";
  const faq = await getFaqForEdit(capabilities, id);
  if (!faq) notFound();
  const [departmentRows, policies, linkable] = await Promise.all([
    listDepartments(capabilities),
    listPublishedPolicies(capabilities),
    listLinkableForms(capabilities),
  ]);
  const published = await Promise.all(
    policies.map((policy) => getPublishedPolicy(capabilities, policy.slug)),
  );
  const departments = departmentOptions(departmentRows);
  const sections = sectionOptions(policies, published);

  return (
    <>
      {saved ? (
        <p role="status" className={styles.saved}>
          Saved.
        </p>
      ) : null}
      <PageHeader
        title={faq.question}
        description={`${statusWords[faq.status]}. Version ${faq.number}.`}
      />
      <p>
        <Link href={`/admin/faq/${faq.id}/history`} prefetch={false}>
          History
        </Link>
        {faq.status === "merged" ? null : (
          <>
            {" · "}
            <Link href={`/admin/faq/${faq.id}/merge`} prefetch={false}>
              Merge into another FAQ
            </Link>
            {faq.phrasings.length > 0 ? (
              <>
                {" · "}
                <Link href={`/admin/faq/${faq.id}/split`} prefetch={false}>
                  Split phrasings off
                </Link>
              </>
            ) : null}
          </>
        )}
      </p>
      {faq.status === "merged" ? (
        <p>
          This FAQ was merged and is no longer changed here. Members asking for it are sent to{" "}
          <Link href={`/admin/faq/${faq.mergedInto}`} prefetch={false}>
            the FAQ it was merged into
          </Link>
          .
        </p>
      ) : (
        <>
          {faq.status === "needs_review" && faq.review ? (
            <ReviewNotice
              sections={linkedViews(faq.review.staleSections, sections)}
              flaggedAt={faq.review.flaggedAt}
            >
              <ConfirmReviewForm key={faq.version} id={faq.id} version={faq.version} />
            </ReviewNotice>
          ) : null}
          <FaqEditor
            key={faq.version}
            id={faq.id}
            version={faq.version}
            initial={{
              question: faq.question,
              answer: faq.answer,
              audiences: faq.audiences,
              phrasings: faq.phrasings.map((phrasing) => phrasing.text),
              linkedSections: linkedViews(faq.linkedSections, sections),
              linkedForm: faq.linkedForm,
            }}
            departments={departments}
            sections={sections}
            forms={formOptions(linkable)}
          />
        </>
      )}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
