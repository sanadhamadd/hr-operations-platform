import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import styles from "@/components/faq/faq.module.css";
import { RestoreForm } from "@/components/faq/faq-forms";
import { VersionEntry } from "@/components/faq/faq-views";
import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import { getFaqForEdit, listFaqVersions } from "@/lib/data/access/faqs";
import { listDepartments } from "@/lib/data/access/org";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { departmentOptions, firstValue } from "../../shared";

export const metadata: Metadata = { title: "FAQ history" };
export const dynamic = "force-dynamic";

export default async function FaqHistoryPage({
  params,
  searchParams,
}: PageProps<"/admin/faq/[id]/history">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const restored = firstValue((await searchParams).restored) === "1";
  const faq = await orUnavailable(getFaqForEdit(capabilities, id));
  if (faq === unavailable) return <ReadUnavailable title="FAQ history" />;
  if (!faq) notFound();
  const lists = await orUnavailable(
    Promise.all([listFaqVersions(capabilities, id), listDepartments(capabilities)]),
  );
  if (lists === unavailable) return <ReadUnavailable title={`${faq.question}: history`} />;
  const [versions, departmentRows] = lists;
  const departments = departmentOptions(departmentRows);
  const restorable = faq.status !== "merged";

  return (
    <>
      {restored ? (
        <p role="status" className={styles.saved}>
          Restored.
        </p>
      ) : null}
      <PageHeader
        title={`${faq.question}: history`}
        description="Every version, newest first. A restore adds a new version; none is ever changed."
      />
      <p>
        <Link href={`/admin/faq/${faq.id}`} prefetch={false}>
          Back to the FAQ
        </Link>
      </p>
      {versions.map((entry, index) => (
        <VersionEntry
          key={entry.id}
          entry={entry}
          previous={versions[index + 1] ?? null}
          departments={departments}
          current={entry.number === faq.number}
        >
          {restorable && entry.number !== faq.number ? (
            <RestoreForm
              key={`${entry.number}-${faq.version}`}
              id={faq.id}
              version={faq.version}
              number={entry.number}
            />
          ) : null}
        </VersionEntry>
      ))}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
