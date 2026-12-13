import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import styles from "@/components/faq/faq.module.css";
import { MergeForm } from "@/components/faq/faq-forms";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { getFaqForEdit, listFaqsForHr } from "@/lib/data/access/faqs";

import { firstValue } from "../../shared";

export const metadata: Metadata = { title: "Merge FAQ" };
export const dynamic = "force-dynamic";

const objectId = /^[0-9a-f]{24}$/;

/**
 * Merges this FAQ into another, which survives. The FAQ to keep is chosen first; then both are
 * shown side by side with what the survivor gains, and the merge is posted with both versions.
 */
export default async function MergeFaqPage({
  params,
  searchParams,
}: PageProps<"/admin/faq/[id]/merge">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const faq = await getFaqForEdit(capabilities, id);
  if (!faq) notFound();
  const back = (
    <p>
      <Link href={`/admin/faq/${faq.id}`} prefetch={false}>
        Back to the FAQ
      </Link>
    </p>
  );
  if (faq.status === "merged") {
    return (
      <>
        <PageHeader title={faq.question} description="Merged." />
        {back}
        <p>This FAQ is already merged, so it cannot be merged again.</p>
      </>
    );
  }

  const chosen = firstValue((await searchParams).into);
  const into =
    chosen && objectId.test(chosen) && chosen !== faq.id
      ? await getFaqForEdit(capabilities, chosen)
      : null;
  const target = into && into.status !== "merged" ? into : null;

  if (!target) {
    const others = (await listFaqsForHr(capabilities)).filter(
      (other) => other.status !== "merged" && other.id !== faq.id,
    );
    return (
      <>
        <PageHeader
          title={`Merge: ${faq.question}`}
          description="Choose the FAQ that says the same and should stay. This one will lead to it."
        />
        {back}
        {others.length === 0 ? (
          <p>There is no other FAQ to merge this one into.</p>
        ) : (
          <form method="get" className={styles.form}>
            <div className={styles.field}>
              <label htmlFor="merge-into">FAQ to keep</label>
              <select id="merge-into" name="into" required defaultValue="">
                <option value="" disabled>
                  Choose…
                </option>
                {others.map((other) => (
                  <option key={other.id} value={other.id}>
                    {other.question}
                  </option>
                ))}
              </select>
            </div>
            <div className={styles.actions}>
              <button type="submit">Compare</button>
            </div>
          </form>
        )}
      </>
    );
  }

  const said = new Set(
    [target.question, ...target.phrasings.map((phrasing) => phrasing.text)].map((text) =>
      text.toLowerCase().replace(/\s+/g, " "),
    ),
  );
  const gained = [faq.question, ...faq.phrasings.map((phrasing) => phrasing.text)].filter(
    (text) => !said.has(text.toLowerCase().replace(/\s+/g, " ")),
  );

  return (
    <>
      <PageHeader
        title={`Merge into: ${target.question}`}
        description="The FAQ kept keeps its question, answer and audiences."
      />
      {back}
      <section aria-labelledby="merged-heading">
        <h2 id="merged-heading">This FAQ, which will lead to the one kept</h2>
        <p>{faq.question}</p>
        <p>{faq.answer}</p>
      </section>
      <section aria-labelledby="kept-heading">
        <h2 id="kept-heading">The FAQ kept</h2>
        <p>{target.question}</p>
        <p>{target.answer}</p>
        <p>It gains these ways of asking:</p>
        {gained.length === 0 ? (
          <p>None: it already has them all.</p>
        ) : (
          <ul>
            {gained.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        )}
      </section>
      <MergeForm
        key={`${faq.version}:${target.version}`}
        id={faq.id}
        version={faq.version}
        into={target.id}
        intoVersion={target.version}
      />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
