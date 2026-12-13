import Link from "next/link";

import peopleStyles from "@/components/people/people.module.css";
import { paragraphsOf, sectionAnchor } from "@/components/policies/policy-view";

/*
 * The FAQs a member reads: each question with its answer and links to the policy sections it is
 * based on. Answers are rendered as text, never as markup. A link goes only to a policy that is
 * published, and to a section's anchor only while the published version still has that section,
 * so no link leads to a page or anchor that is not there.
 */

type LinkedSection = { policyId: string; sectionId: string };

export type ReadableFaq = {
  id: string;
  question: string;
  answer: string;
  linkedSections: readonly LinkedSection[];
};

/** A published policy as the links need it: its address, title and section headings. */
export type LinkedPolicy = {
  id: string;
  slug: string;
  title: string;
  sections: readonly { sectionId: string; heading: string }[];
};

export type FaqLink = { href: string; label: string };

/** The published policies the FAQs link to, so each is read once. */
export function linkedPolicyIds(faqs: readonly ReadableFaq[]): Set<string> {
  return new Set(faqs.flatMap((faq) => faq.linkedSections.map((link) => link.policyId)));
}

/** Where a linked section leads, or null when its policy is not published. */
export function linkTo(link: LinkedSection, policies: readonly LinkedPolicy[]): FaqLink | null {
  const policy = policies.find((candidate) => candidate.id === link.policyId);
  if (!policy) return null;
  const section = policy.sections.find((candidate) => candidate.sectionId === link.sectionId);
  return section
    ? {
        href: `/policies/${policy.slug}#${sectionAnchor(section.sectionId)}`,
        label: `${policy.title}: ${section.heading}`,
      }
    : { href: `/policies/${policy.slug}`, label: policy.title };
}

/** The links an FAQ shows, without repeats. */
export function linksOf(faq: ReadableFaq, policies: readonly LinkedPolicy[]): FaqLink[] {
  const links = new Map<string, FaqLink>();
  for (const link of faq.linkedSections) {
    const target = linkTo(link, policies);
    if (target && !links.has(target.href)) links.set(target.href, target);
  }
  return [...links.values()];
}

export type FaqGroup = { key: string; title: string; faqs: ReadableFaq[] };

export const generalGroup = "General";

/**
 * FAQs grouped by the first published policy each links to, in policy title order; those with no
 * published link come last, under "General". Within a group the FAQs keep the order given.
 */
export function groupFaqs(
  faqs: readonly ReadableFaq[],
  policies: readonly LinkedPolicy[],
): FaqGroup[] {
  const groups = new Map<string, FaqGroup>();
  const general: ReadableFaq[] = [];
  for (const faq of faqs) {
    const policy = faq.linkedSections
      .map((link) => policies.find((candidate) => candidate.id === link.policyId))
      .find((found) => found !== undefined);
    if (!policy) {
      general.push(faq);
      continue;
    }
    const group = groups.get(policy.id) ?? { key: policy.id, title: policy.title, faqs: [] };
    group.faqs.push(faq);
    groups.set(policy.id, group);
  }
  const ordered = [...groups.values()].sort(
    (a, b) => a.title.localeCompare(b.title) || a.key.localeCompare(b.key),
  );
  return general.length > 0
    ? [...ordered, { key: "general", title: generalGroup, faqs: general }]
    : ordered;
}

function Answer({ text }: { text: string }) {
  return (
    <>
      {paragraphsOf(text).map((paragraph, index) => (
        <p key={index}>
          {paragraph.split("\n").map((line, lineIndex) => (
            <span key={lineIndex}>
              {lineIndex > 0 ? <br /> : null}
              {line}
            </span>
          ))}
        </p>
      ))}
    </>
  );
}

function Links({ links }: { links: readonly FaqLink[] }) {
  if (links.length === 0) return null;
  return (
    <ul aria-label="Policy sections">
      {links.map((link) => (
        <li key={link.href}>
          <Link href={link.href} prefetch={false}>
            {link.label}
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** One FAQ on its own page. */
export function FaqView({
  faq,
  policies,
}: {
  faq: ReadableFaq;
  policies: readonly LinkedPolicy[];
}) {
  return (
    <article>
      <h1>{faq.question}</h1>
      <Answer text={faq.answer} />
      <Links links={linksOf(faq, policies)} />
    </article>
  );
}

/** Every FAQ the member may read, grouped by policy. */
export function FaqGroups({
  faqs,
  policies,
}: {
  faqs: readonly ReadableFaq[];
  policies: readonly LinkedPolicy[];
}) {
  if (faqs.length === 0) {
    return <p className={peopleStyles.empty}>There are no questions to show yet.</p>;
  }
  return (
    <>
      {groupFaqs(faqs, policies).map((group) => (
        <section key={group.key} aria-labelledby={`g-${group.key}`}>
          <h2 id={`g-${group.key}`}>{group.title}</h2>
          {group.faqs.map((faq) => (
            <article key={faq.id} aria-labelledby={`q-${faq.id}`}>
              <h3 id={`q-${faq.id}`}>
                <Link href={`/faq/${faq.id}`} prefetch={false}>
                  {faq.question}
                </Link>
              </h3>
              <Answer text={faq.answer} />
              <Links links={linksOf(faq, policies)} />
            </article>
          ))}
        </section>
      ))}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
