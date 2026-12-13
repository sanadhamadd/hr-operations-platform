import type { Metadata } from "next";
import Link from "next/link";

import { PolicyList } from "@/components/policies/policy-list";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { listPolicies } from "@/lib/data/access/policies";

export const metadata: Metadata = { title: "Policies" };
export const dynamic = "force-dynamic";

export default async function PoliciesPage() {
  const { capabilities } = await requireHrAccess();
  const policies = await listPolicies(capabilities);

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
