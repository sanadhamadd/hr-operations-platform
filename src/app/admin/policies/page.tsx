import type { Metadata } from "next";
import Link from "next/link";

import { PolicyList } from "@/components/policies/policy-list";
import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import { listPolicies } from "@/lib/data/access/policies";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

export const metadata: Metadata = { title: "Policies" };
export const dynamic = "force-dynamic";

export default async function PoliciesPage() {
  const { capabilities } = await requireHrAccess();
  const policies = await orUnavailable(listPolicies(capabilities));
  if (policies === unavailable) return <ReadUnavailable title="Policies" />;

  return (
    <>
      <PageHeader
        title="Policies"
        description="The organisation's policies. Open one to edit its draft, publish it or see its history."
      />
      <p>
        <Link href="/admin/policies/new" prefetch={false}>
          New policy
        </Link>
      </p>
      <PolicyList policies={policies} />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
