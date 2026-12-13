import type { Metadata } from "next";

import { NewPolicyForm } from "@/components/policies/policy-forms";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";

export const metadata: Metadata = { title: "New policy" };
export const dynamic = "force-dynamic";

export default async function NewPolicyPage() {
  await requireHrAccess();

  return (
    <>
      <PageHeader
        title="New policy"
        description="A title and the address the policy is found at. Its text is written in the draft that follows."
      />
      <NewPolicyForm />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
