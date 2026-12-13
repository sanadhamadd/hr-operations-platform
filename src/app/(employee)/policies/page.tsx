import type { Metadata } from "next";

import { PublishedList } from "@/components/policies/policy-view";
import { PageHeader } from "@/components/ui/page-header";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { listPublishedPolicies } from "@/lib/data/access/policies";

export const metadata: Metadata = { title: "Policies" };
// Read on every request, so a version HR has just published is the one shown.
export const dynamic = "force-dynamic";

export default async function PoliciesPage() {
  const { capabilities } = await requireEmployeeAccess();
  const policies = await listPublishedPolicies(capabilities);

  return (
    <>
      <PageHeader
        title="Policies"
        description="The organisation's policies, as last published by HR."
      />
      <PublishedList policies={policies} />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
