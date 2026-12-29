import type { Metadata } from "next";

import { PublishedList } from "@/components/policies/policy-view";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { PageHeader } from "@/components/ui/page-header";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { listPublishedPolicies } from "@/lib/data/access/policies";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

export const metadata: Metadata = { title: "Policies" };
// Read on every request, so a version HR has just published is the one shown.
export const dynamic = "force-dynamic";

export default async function PoliciesPage() {
  const { capabilities } = await requireEmployeeAccess();
  // An outage shows as unavailable, never as "no policies published yet".
  const policies = await orUnavailable(listPublishedPolicies(capabilities));
  if (policies === unavailable) return <ReadUnavailable title="Policies" />;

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
