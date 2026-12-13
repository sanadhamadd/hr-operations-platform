import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { employmentStatusWord } from "@/components/people/format";
import { LeaveForm } from "@/components/people/forms/forms";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { getPerson } from "@/lib/data/access/people";

import { blockedReason, editTitle, NoForm } from "../shared";

export const metadata: Metadata = { title: "Leave" };
export const dynamic = "force-dynamic";

export default async function LeavePage({ params }: PageProps<"/admin/people/[id]/edit/leave">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const person = await getPerson(capabilities, id);
  if (!person) notFound();
  const status = person.employmentStatus;
  const blocked =
    blockedReason(capabilities.managesPeople, person) ??
    (status === "active" || status === "on_leave"
      ? null
      : "This person's status cannot be changed here.");

  return (
    <>
      <PageHeader
        title={editTitle("Leave", person)}
        description={`Employment status: ${employmentStatusWord(status)}.`}
      />
      {blocked ? (
        <NoForm reason={blocked} back={`/admin/people/${person.id}`} />
      ) : (
        <LeaveForm id={person.id} version={person.version!} onLeave={status === "on_leave"} />
      )}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
