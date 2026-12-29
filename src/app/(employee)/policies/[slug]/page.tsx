import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { PolicyView } from "@/components/policies/policy-view";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { getPublishedPolicy } from "@/lib/data/access/policies";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

export const metadata: Metadata = { title: "Policy" };
// Read on every request, so a version HR has just published is the one shown.
export const dynamic = "force-dynamic";

/**
 * One policy's published text. A slug with no published version (unknown, never published, or
 * not a slug at all) is not found, so a draft is never shown and its existence is not told.
 */
export default async function PolicyPage({ params }: PageProps<"/policies/[slug]">) {
  const { capabilities } = await requireEmployeeAccess();
  const { slug } = await params;
  // An outage shows as unavailable, never as not found.
  const policy = await orUnavailable(getPublishedPolicy(capabilities, slug));
  if (policy === unavailable) return <ReadUnavailable title="Policy" />;
  if (!policy) notFound();

  return (
    <>
      <p>
        <Link href="/policies" prefetch={false}>
          All policies
        </Link>
      </p>
      <PolicyView policy={policy} />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
