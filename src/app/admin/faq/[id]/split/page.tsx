import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { SplitForm } from "@/components/faq/faq-forms";
import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import { getFaqForEdit } from "@/lib/data/access/faqs";
import { listDepartments } from "@/lib/data/access/org";
import { getPublishedPolicy, listPublishedPolicies } from "@/lib/data/access/policies";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { departmentOptions, linkedViews, sectionOptions } from "../../shared";

export const metadata: Metadata = { title: "Split FAQ" };
export const dynamic = "force-dynamic";

/** Moves some of this FAQ's phrasings to a new FAQ, for a question that deserves its own answer. */
export default async function SplitFaqPage({ params }: PageProps<"/admin/faq/[id]/split">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const faq = await orUnavailable(getFaqForEdit(capabilities, id));
  if (faq === unavailable) return <ReadUnavailable title="Split FAQ" />;
  if (!faq) notFound();
  const back = (
    <p>
      <Link href={`/admin/faq/${faq.id}`} prefetch={false}>
        Back to the FAQ
      </Link>
    </p>
  );
  if (faq.status === "merged" || faq.phrasings.length === 0) {
    return (
      <>
        <PageHeader title={`Split: ${faq.question}`} description="Nothing to split." />
        {back}
        <p>
          {faq.status === "merged"
            ? "This FAQ is merged, so it cannot be split."
            : "This FAQ has no other phrasings to move."}
        </p>
      </>
    );
  }
  const choices = await orUnavailable(
    Promise.all([listDepartments(capabilities), listPublishedPolicies(capabilities)]).then(
      async ([departmentRows, policies]) => ({
        departmentRows,
        policies,
        published: await Promise.all(
          policies.map((policy) => getPublishedPolicy(capabilities, policy.slug)),
        ),
      }),
    ),
  );
  if (choices === unavailable) return <ReadUnavailable title={`Split: ${faq.question}`} />;
  const { departmentRows, policies, published } = choices;
  const sections = sectionOptions(policies, published);

  return (
    <>
      <PageHeader
        title={`Split: ${faq.question}`}
        description="Tick the phrasings that ask something else, and give them their own question."
      />
      {back}
      <SplitForm
        key={faq.version}
        id={faq.id}
        version={faq.version}
        phrasings={faq.phrasings.map((phrasing) => phrasing.text)}
        initial={{
          question: "",
          answer: faq.answer,
          audiences: faq.audiences,
          // A link the published policies no longer have would be refused, so none starts ticked.
          linkedSections: linkedViews(faq.linkedSections, sections).filter(
            (link) => link.label !== null,
          ),
        }}
        departments={departmentOptions(departmentRows)}
      />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
