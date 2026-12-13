import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { DetailsForm } from "@/components/people/forms/forms";
import { PageHeader } from "@/components/ui/page-header";
import { requireHrAccess } from "@/lib/auth/session";
import { getPerson } from "@/lib/data/access/people";

import { blockedReason, editTitle, NoForm } from "../shared";

export const metadata: Metadata = { title: "Edit details" };
export const dynamic = "force-dynamic";

export default async function EditDetailsPage({
  params,
}: PageProps<"/admin/people/[id]/edit/details">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const person = await getPerson(capabilities, id);
  if (!person) notFound();
  const blocked = blockedReason(capabilities.managesPeople, person);

  return (
    <>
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
