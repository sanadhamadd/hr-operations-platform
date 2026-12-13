import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { VersionList } from "@/components/policies/policy-list";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { getPolicyForEdit, listPolicyVersions } from "@/lib/data/access/policies";

export const metadata: Metadata = { title: "Policy history" };
export const dynamic = "force-dynamic";

export default async function PolicyHistoryPage({
  params,
}: PageProps<"/admin/policies/[id]/history">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const policy = await getPolicyForEdit(capabilities, id);
  if (!policy) notFound();
  const versions = await listPolicyVersions(capabilities, id);

  return (
    <>
      <PageHeader
        title={`${policy.title}: history`}
        description="Every published version, newest first. Published versions never change."
      />
      <p>
        <Link href={`/admin/policies/${policy.id}`} prefetch={false}>
          Back to the policy
        </Link>
      </p>
      <VersionList policyId={policy.id} versions={versions} />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
