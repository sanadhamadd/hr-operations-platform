import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { PolicyView } from "@/components/policies/policy-view";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import { getPolicyVersion } from "@/lib/data/access/policies";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

export const metadata: Metadata = { title: "Past policy version" };
export const dynamic = "force-dynamic";

/** One published version of a policy, read-only, as it was published; for HR. */
export default async function PolicyVersionPage({
  params,
}: PageProps<"/admin/policies/[id]/history/[number]">) {
  const { capabilities } = await requireHrAccess();
  const { id, number } = await params;
  const parsed = /^\d{1,9}$/.test(number) ? Number(number) : 0;
  const version =
    parsed > 0 ? await orUnavailable(getPolicyVersion(capabilities, id, parsed)) : null;
  if (version === unavailable) return <ReadUnavailable title="Policy version" />;
  if (!version) notFound();

  return (
    <>
      <p>
        <Link href={`/admin/policies/${id}/history`} prefetch={false}>
          Back to the history
        </Link>
      </p>
      <PolicyView policy={version} />
      <p>
        Published by account <code>{version.publishedBy}</code>. What changed: {version.changeNote}
      </p>
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
