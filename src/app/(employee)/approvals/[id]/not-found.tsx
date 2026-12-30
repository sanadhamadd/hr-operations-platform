import Link from "next/link";

import { PageHeader } from "@/components/ui/page-header";

/*
 * What a manager sees for a request that isn't theirs to decide: one that has moved on, been
 * skipped, closed or reassigned, and one that doesn't exist, answer alike, so the page tells
 * nothing about a request the viewer may not see. A stale "waiting for your decision" notice ends
 * here.
 */
export default function ApprovalNotFound() {
  return (
    <>
      <PageHeader
        title="Request to approve"
        description="This request isn't waiting on you any more, or doesn't exist."
      />
      <p>
        <Link href="/approvals" prefetch={false}>
          Back to Approvals
        </Link>
      </p>
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
