import type { Metadata } from "next";

import { FaqEditor } from "@/components/faq/faq-forms";
import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import { listLinkableForms } from "@/lib/data/access/faqs";
import { listDepartments } from "@/lib/data/access/org";
import { getPublishedPolicy, listPublishedPolicies } from "@/lib/data/access/policies";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { departmentOptions, formOptions, sectionOptions } from "../shared";

export const metadata: Metadata = { title: "New FAQ" };
export const dynamic = "force-dynamic";

// No audience is ticked: who an FAQ is for is always chosen, never assumed to be everyone.
const empty = {
  question: "",
  answer: "",
  audiences: [],
  phrasings: [],
  linkedSections: [],
  linkedForm: null,
};

export default async function NewFaqPage() {
  const { capabilities } = await requireHrAccess();
  const choices = await orUnavailable(
    Promise.all([
      listDepartments(capabilities),
      listPublishedPolicies(capabilities),
      listLinkableForms(capabilities),
    ]).then(async ([departmentRows, policies, linkable]) => ({
      departmentRows,
      policies,
      linkable,
      published: await Promise.all(
        policies.map((policy) => getPublishedPolicy(capabilities, policy.slug)),
      ),
    })),
  );
  if (choices === unavailable) return <ReadUnavailable title="New FAQ" />;
  const { departmentRows, policies, linkable, published } = choices;
  const departments = departmentOptions(departmentRows);
  const sections = sectionOptions(policies, published);

  return (
    <>
      <PageHeader
        title="New FAQ"
        description="A question, its answer, who reads it, and the policy sections it rests on."
      />
      <FaqEditor
        initial={empty}
        departments={departments}
        sections={sections}
        forms={formOptions(linkable)}
      />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
