import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { employmentStatusWord, formatDate } from "@/components/people/format";
import { PersonHeader } from "@/components/people/person-header";
import { AnonymisedBadge, PersonLink } from "@/components/people/person-list";
import styles from "@/components/people/people.module.css";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess } from "@/lib/auth/session";
import { listDepartments, listLocations } from "@/lib/data/access/org";
import { getPerson, openPersonRecord } from "@/lib/data/access/people";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { firstValue, orgNames } from "../shared";
import { blockedReason } from "./edit/shared";
import { RecordingDown } from "./recording-down";

export const metadata: Metadata = { title: "Person" };
export const dynamic = "force-dynamic";

export default async function PersonPage({
  params,
  searchParams,
}: PageProps<"/admin/people/[id]">) {
  const { capabilities } = await requireHrAccess();
  const { id } = await params;
  const saved = firstValue((await searchParams).saved) === "1";
  const opened = await orUnavailable(openPersonRecord(capabilities, id));
  if (opened === unavailable) return <ReadUnavailable title="Person" />;
  if (!opened) notFound();
  const { person, recordingDown } = opened;
  const read = await orUnavailable(
    Promise.all([
      person.managerId ? getPerson(capabilities, person.managerId) : null,
      listDepartments(capabilities),
      listLocations(capabilities),
    ]),
  );
  if (read === unavailable) return <ReadUnavailable title="Person" />;
  const [manager, departments, locations] = read;
  const org = orgNames([departments, locations]);

  const editable = !blockedReason(capabilities.managesPeople, person);
  const status = person.employmentStatus;

  return (
    <>
      <RecordingDown shown={recordingDown} />
      {saved ? <p role="status">Saved.</p> : null}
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
      {editable ? (
        <nav aria-label="Change this person" className={styles.links}>
          <a href={`/admin/people/${person.id}/edit/details`} rel="noreferrer">
            Edit details
          </a>
          <a href={`/admin/people/${person.id}/edit/organisation`} rel="noreferrer">
            Edit organisation
          </a>
          {status === "active" || status === "on_leave" ? (
            <a href={`/admin/people/${person.id}/edit/leave`} rel="noreferrer">
              {status === "active" ? "Put on leave" : "Return from leave"}
            </a>
          ) : null}
        </nav>
      ) : null}
      {capabilities.managesPeople && !person.anonymisedAt ? (
        <nav aria-label="Access and employment" className={styles.links}>
          <a href={`/admin/people/${person.id}/account`} rel="noreferrer">
            Account
          </a>
          <a href={`/admin/people/${person.id}/status`} rel="noreferrer">
            Status
          </a>
        </nav>
      ) : null}
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
