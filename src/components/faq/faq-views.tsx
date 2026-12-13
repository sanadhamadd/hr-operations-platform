import Link from "next/link";

import type { FaqListing, FaqVersionEntry } from "@/lib/data/access/faqs";

import { lineDiff } from "./diff";
import styles from "./faq.module.css";
import {
  audienceWord,
  kindWords,
  missingSection,
  statusWords,
  type LinkedSectionView,
  type Option,
} from "./labels";

const dateTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" });

export const formatWhen = (value: Date) => dateTime.format(value);

const audiencesOf = (values: readonly string[], departments: readonly Option[]) =>
  values.map((value) => audienceWord(value, departments)).join(", ");

/** Every FAQ HR may change, with its status, audiences and current version. */
export function FaqTable({
  faqs,
  departments,
}: {
  faqs: readonly FaqListing[];
  departments: readonly Option[];
}) {
  if (faqs.length === 0) return <p>No FAQs match.</p>;
  return (
    <table className={styles.table}>
      <thead>
        <tr>
          <th scope="col">Question</th>
          <th scope="col">Status</th>
          <th scope="col">Who reads it</th>
          <th scope="col">Version</th>
          <th scope="col">Changed</th>
        </tr>
      </thead>
      <tbody>
        {faqs.map((faq) => (
          <tr key={faq.id}>
            <td>
              <Link href={`/admin/faq/${faq.id}`} prefetch={false}>
                {faq.question}
              </Link>
            </td>
            <td>{statusWords[faq.status]}</td>
            <td>{audiencesOf(faq.audiences, departments)}</td>
            <td>{faq.number}</td>
            <td>{formatWhen(faq.updatedAt)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The lines of `before` and `after`, marked as kept, added or removed; text only, never markup. */
export function TextDiff({
  label,
  before,
  after,
}: {
  label: string;
  before: string;
  after: string;
}) {
  if (before === after) return null;
  return (
    <div>
      <p>{label} changed:</p>
      <pre className={styles.diff}>
        {lineDiff(before, after).map((line, index) => (
          <span
            key={index}
            className={
              line.kind === "added" ? styles.added : line.kind === "removed" ? styles.removed : ""
            }
          >
            {line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  "}
            {line.text}
          </span>
        ))}
      </pre>
    </div>
  );
}

/**
 * One version in an FAQ's history: its number, kind, author's account id, when and why, and what
 * changed in the question and answer since the version before it.
 */
export function VersionEntry({
  entry,
  previous,
  departments,
  current,
  children,
}: {
  entry: FaqVersionEntry;
  previous: FaqVersionEntry | null;
  departments: readonly Option[];
  current: boolean;
  children?: React.ReactNode;
}) {
  return (
    <section className={styles.version} aria-labelledby={`version-${entry.number}`}>
      <h2 id={`version-${entry.number}`}>
        Version {entry.number}
        {current ? " (current)" : ""}
      </h2>
      <p>
        {kindWords[entry.kind] ?? "Changed"} {formatWhen(entry.at)} by account{" "}
        <code>{entry.changedBy}</code>. Reason: {entry.reason}
      </p>
      <p>Who reads it: {audiencesOf(entry.audiences, departments)}</p>
      {previous ? (
        <>
          <TextDiff label="The question" before={previous.question} after={entry.question} />
          <TextDiff label="The answer" before={previous.answer} after={entry.answer} />
        </>
      ) : (
        <>
          <p>Question: {entry.question}</p>
          <pre className={styles.diff}>{entry.answer}</pre>
        </>
      )}
      {children}
    </section>
  );
}

/** Why an FAQ needs review: the linked sections a policy publish changed or removed. */
export function ReviewNotice({
  sections,
  flaggedAt,
  children,
}: {
  sections: readonly LinkedSectionView[];
  flaggedAt: Date;
  children?: React.ReactNode;
}) {
  return (
    <section aria-labelledby="review-heading" className={styles.review}>
      <h2 id="review-heading">Needs review</h2>
      <p>
        Since {formatWhen(flaggedAt)}, a policy this FAQ links to has changed. Check the answer
        against these sections, then confirm it or save an edit:
      </p>
      <ul>
        {sections.map((section) => (
          <li key={`${section.policyId}:${section.sectionId}`}>
            {section.label ?? missingSection}
          </li>
        ))}
      </ul>
      {children}
    </section>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
