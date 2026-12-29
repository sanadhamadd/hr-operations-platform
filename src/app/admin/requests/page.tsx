import type { Metadata } from "next";

import { DoneNotice, QueueList } from "@/components/requests/queue-list";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { hrQueue } from "@/lib/data/access/approvals";
import { orUnavailable } from "@/lib/data/access/unavailable";

export const metadata: Metadata = { title: "Requests" };
export const dynamic = "force-dynamic";

/*
 * HR's queue, oldest first: requests at the HR step, and manager steps only HR can end, marked
 * with what to do: a step no manager can decide is moved on or closed, and a leaver's request is
 * closed. The viewer's own requests are never listed.
 */
export default async function HrRequestsPage({ searchParams }: PageProps<"/admin/requests">) {
  const { capabilities } = await requireHrAccess();
  const { done } = await searchParams;
  const queue = await orUnavailable(hrQueue(capabilities), null);
  return (
    <>
      <PageHeader
        title="Requests"
        description="Requests waiting on HR, and those only HR can move on, oldest first."
      />
      <DoneNotice done={done} />
      <QueueList queue={queue} base="/admin/requests" flags />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
