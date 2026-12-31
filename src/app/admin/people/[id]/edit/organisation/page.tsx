import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { OrganisationForm } from "@/components/people/forms/forms";
import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import { listDepartments, listLocations } from "@/lib/data/access/org";
import { openPersonRecord } from "@/lib/data/access/people";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { blockedReason, dateValue, editTitle, NoForm } from "../shared";
import { RecordingDown } from "../../recording-down";

export const metadata: Metadata = { title: "Edit organisation" };
export const dynamic = "force-dynamic";

const options = (items: { id: string; name: string }[]) =>
  items.map((item) => ({ value: item.id, label: item.name }));

export default async function EditOrganisationPage({
  params,
}: PageProps<"/admin/people/[id]/edit/organisation">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const opened = await orUnavailable(openPersonRecord(capabilities, id));
  if (opened === unavailable) return <ReadUnavailable title="Edit organisation" />;
  if (!opened) notFound();
  const { person, recordingDown } = opened;
  const blocked = blockedReason(capabilities.managesPeople, person);
  // The lists are read only for a form that will be shown, and the form never opens without them:
  // empty lists would lose the person's current department and location.
  const lists = blocked
    ? [[], []]
    : await orUnavailable(
        Promise.all([listDepartments(capabilities), listLocations(capabilities)]),
      );
  if (lists === unavailable)
    return <ReadUnavailable title={editTitle("Edit organisation", person)} />;
  const [departments, locations] = lists;

  return (
    <>
      <RecordingDown shown={recordingDown} />
      <PageHeader
        title={editTitle("Edit organisation", person)}
        description="The person's department, location and start date."
      />
      {blocked ? (
        <NoForm reason={blocked} back={`/admin/people/${person.id}`} />
      ) : (
        <OrganisationForm
          id={person.id}
          version={person.version!}
          departments={options(departments)}
          locations={options(locations)}
          current={{
            departmentId: person.departmentId,
            locationId: person.locationId,
            startDate: dateValue(person.startDate),
          }}
        />
      )}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
