import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { employmentStatusWord, formatDate } from "@/components/people/format";
import { PersonHeader } from "@/components/people/person-header";
import { AnonymisedBadge, PersonLink } from "@/components/people/person-list";
import styles from "@/components/people/people.module.css";
import { requireHrAccess } from "@/lib/auth/session";
import { listDepartments, listLocations } from "@/lib/data/access/org";
import { getPerson } from "@/lib/data/access/people";

import { orgNames } from "../shared";

export const metadata: Metadata = { title: "Person" };
export const dynamic = "force-dynamic";

export default async function PersonPage({ params }: PageProps<"/admin/people/[id]">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const person = await getPerson(capabilities, id);
  if (!person) notFound();
  const manager = person.managerId ? await getPerson(capabilities, person.managerId) : null;
  const org = orgNames(
    await Promise.all([listDepartments(capabilities), listLocations(capabilities)]),
  );

  return (
    <>
      <PersonHeader
        person={person}
        description="The person's record. Account roles and access are not shown here."
      />
      <AnonymisedBadge anonymisedAt={person.anonymisedAt} />
      <dl className={styles.details}>
        <dt>Job title</dt>
        <dd>{person.jobTitle ? <bdi>{person.jobTitle}</bdi> : "None"}</dd>
        <dt>Department</dt>
        <dd>
          <bdi>{org.departments.get(person.departmentId ?? "") ?? "Unknown department"}</bdi>
        </dd>
        <dt>Location</dt>
        <dd>
          <bdi>{org.locations.get(person.locationId ?? "") ?? "Unknown location"}</bdi>
        </dd>
        <dt>Manager</dt>
        <dd>{manager ? <PersonLink person={manager} /> : person.managerId ? "Unknown" : "None"}</dd>
        <dt>Work email</dt>
        <dd>{person.workEmail ? <bdi>{person.workEmail}</bdi> : "None"}</dd>
        <dt>Employment status</dt>
        <dd>{employmentStatusWord(person.employmentStatus)}</dd>
        <dt>Start date</dt>
        <dd>{formatDate(person.startDate)}</dd>
        {person.leftOn ? (
          <>
            <dt>Leaving date</dt>
            <dd>{formatDate(person.leftOn)}</dd>
          </>
        ) : null}
      </dl>
      <nav aria-label="About this person" className={styles.links}>
        <a href={`/admin/people/${person.id}/team`} rel="noreferrer">
          Team
        </a>
        <a href={`/admin/people/${person.id}/history`} rel="noreferrer">
          History
        </a>
      </nav>
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
