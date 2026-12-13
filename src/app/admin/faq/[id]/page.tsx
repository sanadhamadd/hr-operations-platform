import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import styles from "@/components/faq/faq.module.css";
import { FaqEditor } from "@/components/faq/faq-forms";
import { statusWords } from "@/components/faq/labels";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { getFaqForEdit } from "@/lib/data/access/faqs";

import { departmentOptions, firstValue, linkedViews, sectionOptions } from "../shared";

export const metadata: Metadata = { title: "FAQ" };
export const dynamic = "force-dynamic";

export default async function FaqPage({ params, searchParams }: PageProps<"/admin/faq/[id]">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const saved = firstValue((await searchParams).saved) === "1";
  const faq = await getFaqForEdit(capabilities, id);
  if (!faq) notFound();
  const [departments, sections] = await Promise.all([
    departmentOptions(capabilities),
    sectionOptions(capabilities),
  ]);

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
          }}
          departments={departments}
          sections={sections}
        />
      )}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
