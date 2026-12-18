import type { Metadata } from "next";
import Link from "next/link";

import styles from "@/components/faq/faq.module.css";
import { FaqTable } from "@/components/faq/faq-views";
import { namedAudiences, statusWords } from "@/components/faq/labels";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { listFaqsForHr, staleAnswerCounts, type StaleAnswerCount } from "@/lib/data/access/faqs";
import { listDepartments } from "@/lib/data/access/org";

import { departmentOptions, firstValue } from "./shared";

export const metadata: Metadata = { title: "FAQ" };
export const dynamic = "force-dynamic";

export default async function FaqListPage({ searchParams }: PageProps<"/admin/faq">) {
  const { capabilities } = await requireHrAccess();
  const query = await searchParams;
  const departments = departmentOptions(await listDepartments(capabilities));
  // A filter that is not a status or an audience is dropped, so the list shows every FAQ.
  const status = firstValue(query.status);
  const audience = firstValue(query.audience);
  const audiences = [...namedAudiences, ...departments];
  const filter = {
    status: status && Object.hasOwn(statusWords, status) ? status : undefined,
    audience:
      audience && audiences.some((option) => option.value === audience) ? audience : undefined,
  };
  const faqs = await listFaqsForHr(capabilities, filter);
  // An advisory count: if it cannot be read in time, the list shows without it.
  const stale: Record<string, StaleAnswerCount> = await staleAnswerCounts(
    capabilities,
    faqs.map((faq) => faq.id),
  ).catch(() => ({}));
  const staleFaqs = faqs.filter((faq) => Object.hasOwn(stale, faq.id));
  // The review queue: FAQs a policy publish marked, until each is confirmed or edited.
  const waiting =
    filter.status === "needs_review"
      ? faqs.length
      : (await listFaqsForHr(capabilities, { status: "needs_review" })).length;

  return (
    <>
      <PageHeader
        title="FAQ"
        description="The answers members read. Open one to change it or see its history."
      />
      <p>
        <Link href="/admin/faq/new" prefetch={false}>
          New FAQ
        </Link>
        {" · "}
        <Link href="/admin/faq?status=needs_review" prefetch={false}>
          Needs review ({waiting})
        </Link>
      </p>
      <form method="get" action="/admin/faq" className={styles.filters}>
        <label>
          Status
          <select name="status" defaultValue={filter.status ?? ""}>
            <option value="">Any status</option>
            {Object.entries(statusWords).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Who reads it
          <select name="audience" defaultValue={filter.audience ?? ""}>
            <option value="">Anyone</option>
            {audiences.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <button type="submit">Show</button>
      </form>
      <FaqTable faqs={faqs} departments={departments} />
      {staleFaqs.length > 0 ? (
        <section aria-labelledby="older-answers">
          <h2 id="older-answers">Answers from an older version</h2>
          <p>
            Questions answered in the last 90 days from a version of the FAQ that has since changed.
            Under 5 is shown without a number.
          </p>
          <ul>
            {staleFaqs.map((faq) => {
              const { count } = stale[faq.id]!;
              return (
                <li key={faq.id}>
                  <Link href={`/admin/faq/${faq.id}`} prefetch={false}>
                    {faq.question}
                  </Link>
                  : {count === null ? "under 5" : count}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
