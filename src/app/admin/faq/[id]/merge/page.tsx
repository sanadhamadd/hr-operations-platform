import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import styles from "@/components/faq/faq.module.css";
import { MergeForm } from "@/components/faq/faq-forms";
import { audienceWord } from "@/components/faq/labels";
import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import { getFaqForEdit, listFaqsForHr } from "@/lib/data/access/faqs";
import { listDepartments } from "@/lib/data/access/org";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { audiencesLost, departmentOptions, firstValue } from "../../shared";

export const metadata: Metadata = { title: "Merge FAQ" };
export const dynamic = "force-dynamic";

const objectId = /^[0-9a-f]{24}$/;

/**
 * Merges this FAQ into another, which survives. The FAQ to keep is chosen first; then both are
 * shown side by side with who each is for and what the survivor gains, and the merge is posted
 * with both versions. When the FAQ kept reaches fewer people, the page names who will no longer
 * see this FAQ's wording, before anything is confirmed.
 */
export default async function MergeFaqPage({
  params,
  searchParams,
}: PageProps<"/admin/faq/[id]/merge">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const faq = await orUnavailable(getFaqForEdit(capabilities, id));
  if (faq === unavailable) return <ReadUnavailable title="Merge FAQ" />;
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
      ? await orUnavailable(getFaqForEdit(capabilities, chosen))
      : null;
  // Never the chooser in its place, which would read as if the chosen FAQ were gone.
  if (into === unavailable) return <ReadUnavailable title={`Merge: ${faq.question}`} />;
  const target = into && into.status !== "merged" ? into : null;

  if (!target) {
    const all = await orUnavailable(listFaqsForHr(capabilities));
    // Never "no other FAQ to merge into".
    if (all === unavailable) return <ReadUnavailable title={`Merge: ${faq.question}`} />;
    const others = all.filter((other) => other.status !== "merged" && other.id !== faq.id);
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
  const departmentRows = await orUnavailable(listDepartments(capabilities));
  if (departmentRows === unavailable) return <ReadUnavailable title={`Merge: ${faq.question}`} />;
  const departments = departmentOptions(departmentRows);
  const words = (audiences: readonly string[]) =>
    audiences.map((audience) => audienceWord(audience, departments)).join(", ");
  const lost = audiencesLost(faq.audiences, target.audiences);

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
        <p>For: {words(faq.audiences)}</p>
      </section>
      <section aria-labelledby="kept-heading">
        <h2 id="kept-heading">The FAQ kept</h2>
        <p>{target.question}</p>
        <p>{target.answer}</p>
        <p>For: {words(target.audiences)}</p>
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
      {lost.length > 0 ? (
        <p role="note">
          The FAQ kept is not shown to everyone this one is. After the merge, this wording is no
          longer shown to: {words(lost)}.
        </p>
      ) : null}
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
