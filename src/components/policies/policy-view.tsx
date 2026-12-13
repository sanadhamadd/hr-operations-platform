import Link from "next/link";

import peopleStyles from "@/components/people/people.module.css";
import { formatDate } from "@/components/people/format";

import styles from "./policies.module.css";

/*
 * What every member reads of a policy: its published text, version number and date. The text is
 * rendered as text, never as markup, so nothing written in a policy can add to the page. The
 * change note is written for HR and is not shown here.
 */

type Section = { sectionId: string; heading: string; body: string };

export type ReadablePolicy = {
  title: string;
  number: number;
  publishedAt: Date;
  sections: readonly Section[];
};

export type ReadableSummary = {
  id: string;
  slug: string;
  title: string;
  number: number;
  publishedAt: Date;
};

/** The anchor of a section; section ids are kept from one version to the next. */
export const sectionAnchor = (sectionId: string) => `s-${sectionId}`;

export const versionLine = (policy: { number: number; publishedAt: Date }) =>
  `Version ${policy.number}, published ${formatDate(policy.publishedAt)}`;

/** A body's paragraphs: split on blank lines, with single line breaks kept inside each. */
export function paragraphsOf(body: string): string[] {
  return body
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);
}

function Paragraph({ text }: { text: string }) {
  const lines = text.split("\n");
  return (
    <p>
      {lines.map((line, index) => (
        <span key={index}>
          {index > 0 ? <br /> : null}
          {line}
        </span>
      ))}
    </p>
  );
}

export function PolicyView({ policy }: { policy: ReadablePolicy }) {
  return (
    <article>
      <h1>{policy.title}</h1>
      <p className={peopleStyles.muted}>{versionLine(policy)}</p>
      {policy.sections.length > 1 ? (
        <nav aria-label="Sections">
          <ol>
            {policy.sections.map((section) => (
              <li key={section.sectionId}>
                <a href={`#${sectionAnchor(section.sectionId)}`}>{section.heading}</a>
              </li>
            ))}
          </ol>
        </nav>
      ) : null}
      {policy.sections.map((section) => (
        <section
          key={section.sectionId}
          aria-labelledby={sectionAnchor(section.sectionId)}
          className={styles.section}
        >
          <h2 id={sectionAnchor(section.sectionId)}>{section.heading}</h2>
          {paragraphsOf(section.body).map((paragraph, index) => (
            <Paragraph key={index} text={paragraph} />
          ))}
        </section>
      ))}
    </article>
  );
}

export function PublishedList({ policies }: { policies: readonly ReadableSummary[] }) {
  if (policies.length === 0) {
    return <p className={peopleStyles.empty}>No policies have been published yet.</p>;
  }
  return (
    <ul className={peopleStyles.list}>
      {policies.map((policy) => (
        <li key={policy.id} className={peopleStyles.row}>
          <Link href={`/policies/${policy.slug}`} prefetch={false}>
            {policy.title}
          </Link>{" "}
          <span className={peopleStyles.muted}>{versionLine(policy)}</span>
        </li>
      ))}
    </ul>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
