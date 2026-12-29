import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { DoneNotice, QueueList } from "@/components/requests/queue-list";
import { decidesManagerSteps } from "@/components/requests/results";
import { PageHeader } from "@/components/ui/page-header";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { managerQueue } from "@/lib/data/access/approvals";
import { orUnavailable } from "@/lib/data/access/unavailable";

export const metadata: Metadata = { title: "Approvals" };
export const dynamic = "force-dynamic";

/*
 * The requests waiting on the viewer as a manager: their current direct reports' manager steps,
 * oldest first. The page is for managers and HR; anyone else is told it doesn't exist. The data
 * layer's direct-report check is the real one.
 */
export default async function ApprovalsPage({ searchParams }: PageProps<"/approvals">) {
  const { capabilities } = await requireEmployeeAccess();
  if (!decidesManagerSteps(capabilities)) notFound();
  const { done } = await searchParams;
  const queue = await orUnavailable(managerQueue(capabilities), null);
  return (
    <>
      <PageHeader
        title="Approvals"
        description="Requests from the people you manage that wait on your decision, oldest first."
      />
      <DoneNotice done={done} />
      <QueueList queue={queue} base="/approvals" />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
