import type { Metadata } from "next";

import { FaqGroups, linkedPolicyIds } from "@/components/faq/faq-view";
import { PageHeader } from "@/components/ui/page-header";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { listFaqs } from "@/lib/data/access/faqs";
import { getPublishedPolicy, listPublishedPolicies } from "@/lib/data/access/policies";

export const metadata: Metadata = { title: "FAQ" };
// Read on every request, so a change HR has just made to an FAQ is the one shown.
export const dynamic = "force-dynamic";

export default async function FaqPage() {
  const { capabilities } = await requireEmployeeAccess();
  const [faqs, published] = await Promise.all([
    listFaqs(capabilities),
    listPublishedPolicies(capabilities),
  ]);
  const linked = linkedPolicyIds(faqs);
  const policies = (
    await Promise.all(
      published
        .filter((policy) => linked.has(policy.id))
        .map((policy) => getPublishedPolicy(capabilities, policy.slug)),
    )
  ).filter((policy) => policy !== null);

  return (
    <>
      <PageHeader title="FAQ" description="Answers to common questions, from HR." />
      <FaqGroups faqs={faqs} policies={policies} />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
