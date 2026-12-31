import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { DetailsForm } from "@/components/people/forms/forms";
import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import { openPersonRecord } from "@/lib/data/access/people";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { blockedReason, editTitle, NoForm } from "../shared";
import { RecordingDown } from "../../recording-down";

export const metadata: Metadata = { title: "Edit details" };
export const dynamic = "force-dynamic";

export default async function EditDetailsPage({
  params,
}: PageProps<"/admin/people/[id]/edit/details">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const opened = await orUnavailable(openPersonRecord(capabilities, id));
  if (opened === unavailable) return <ReadUnavailable title="Edit details" />;
  if (!opened) notFound();
  const { person, recordingDown } = opened;
  const blocked = blockedReason(capabilities.managesPeople, person);

  return (
    <>
      <RecordingDown shown={recordingDown} />
      <PageHeader
        title={editTitle("Edit details", person)}
        description="The person's name and job title."
      />
      {blocked ? (
        <NoForm reason={blocked} back={`/admin/people/${person.id}`} />
      ) : (
        <DetailsForm
          id={person.id}
          version={person.version!}
          name={person.name}
          jobTitle={person.jobTitle}
        />
      )}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
