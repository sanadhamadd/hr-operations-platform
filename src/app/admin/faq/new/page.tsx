import type { Metadata } from "next";

import { FaqEditor } from "@/components/faq/faq-forms";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { listDepartments } from "@/lib/data/access/org";
import { getPublishedPolicy, listPublishedPolicies } from "@/lib/data/access/policies";

import { departmentOptions, sectionOptions } from "../shared";

export const metadata: Metadata = { title: "New FAQ" };
export const dynamic = "force-dynamic";

// No audience is ticked: who an FAQ is for is always chosen, never assumed to be everyone.
const empty = { question: "", answer: "", audiences: [], phrasings: [], linkedSections: [] };

export default async function NewFaqPage() {
  const { capabilities } = await requireHrAccess();
  const [departmentRows, policies] = await Promise.all([
    listDepartments(capabilities),
    listPublishedPolicies(capabilities),
  ]);
  const published = await Promise.all(
    policies.map((policy) => getPublishedPolicy(capabilities, policy.slug)),
  );
  const departments = departmentOptions(departmentRows);
  const sections = sectionOptions(policies, published);

  return (
    <>
      <PageHeader
        title="New FAQ"
        description="A question, its answer, who reads it, and the policy sections it rests on."
      />
      <FaqEditor initial={empty} departments={departments} sections={sections} />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
