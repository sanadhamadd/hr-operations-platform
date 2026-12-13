import type { Metadata } from "next";

import { FaqEditor } from "@/components/faq/faq-forms";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";

import { departmentOptions, sectionOptions } from "../shared";

export const metadata: Metadata = { title: "New FAQ" };
export const dynamic = "force-dynamic";

const empty = { question: "", answer: "", audiences: ["all"], phrasings: [], linkedSections: [] };

export default async function NewFaqPage() {
  const { capabilities } = await requireHrAccess();
  const [departments, sections] = await Promise.all([
    departmentOptions(capabilities),
    sectionOptions(capabilities),
  ]);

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
