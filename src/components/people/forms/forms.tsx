"use client";

import {
  createPersonAction,
  setLeaveAction,
  updateDetailsAction,
  updateOrganisationAction,
} from "@/app/admin/people/actions";

import { PersonForm, type FieldSpec, type FormAction } from "./person-form";

/*
 * The forms for the plain changes: details, organisation, leave and a new person. Each page passes
 * only what its form shows (the id, the version, the current values and the org lists), and the
 * action decides everything else.
 */

export type Option = { value: string; label: string };
export type Names = { given: string; family: string; preferred?: string };

const personPage = (id: string) => `/admin/people/${id}`;

const nameFields = (name?: Names): FieldSpec[] => [
  { name: "givenName", label: "Given name", kind: "text", initial: name?.given ?? "" },
  { name: "familyName", label: "Family name", kind: "text", initial: name?.family ?? "" },
  {
    name: "preferredName",
    label: "Preferred name",
    kind: "text",
    initial: name?.preferred ?? "",
    optional: true,
  },
];

const orgFields = (
  departments: readonly Option[],
  locations: readonly Option[],
  current: { departmentId?: string; locationId?: string; startDate?: string },
): FieldSpec[] => [
  {
    name: "departmentId",
    label: "Department",
    kind: "select",
    initial: current.departmentId ?? "",
    options: departments,
  },
  {
    name: "locationId",
    label: "Location",
    kind: "select",
    initial: current.locationId ?? "",
    options: locations,
  },
  { name: "startDate", label: "Start date", kind: "date", initial: current.startDate ?? "" },
];

export function DetailsForm({
  id,
  version,
  name,
  jobTitle,
}: {
  id: string;
  version: number;
  name?: Names;
  jobTitle?: string;
}) {
  return (
    <PersonForm
      action={updateDetailsAction as FormAction}
      name="updateDetails"
      hidden={{ id, version: String(version) }}
      fields={[
        ...nameFields(name),
        { name: "jobTitle", label: "Job title", kind: "text", initial: jobTitle ?? "" },
      ]}
      submitLabel="Save details"
      page={`${personPage(id)}/edit/details`}
      savedTo={personPage(id)}
      cancelTo={personPage(id)}
    />
  );
}

export function OrganisationForm({
  id,
  version,
  departments,
  locations,
  current,
}: {
  id: string;
  version: number;
  departments: readonly Option[];
  locations: readonly Option[];
  current: { departmentId?: string; locationId?: string; startDate?: string };
}) {
  return (
    <PersonForm
      action={updateOrganisationAction as FormAction}
      name="updateOrganisation"
      hidden={{ id, version: String(version) }}
      fields={orgFields(departments, locations, current)}
      submitLabel="Save organisation"
      page={`${personPage(id)}/edit/organisation`}
      savedTo={personPage(id)}
      cancelTo={personPage(id)}
    />
  );
}

/** One button: the status pair it changes is fixed by the action, from the current status. */
export function LeaveForm({
  id,
  version,
  onLeave,
}: {
  id: string;
  version: number;
  onLeave: boolean;
}) {
  return (
    <PersonForm
      action={setLeaveAction as FormAction}
      name="setLeave"
      hidden={{ id, version: String(version), leave: onLeave ? "end" : "start" }}
      fields={[]}
      submitLabel={onLeave ? "Return from leave" : "Put on leave"}
      page={`${personPage(id)}/edit/leave`}
      savedTo={personPage(id)}
      cancelTo={personPage(id)}
    />
  );
}

export function CreateForm({
  managerId,
  departments,
  locations,
}: {
  managerId: string;
  departments: readonly Option[];
  locations: readonly Option[];
}) {
  return (
    <PersonForm
      action={createPersonAction as FormAction}
      name="createPerson"
      hidden={{ managerId }}
      fields={[
        { name: "employeeNumber", label: "Employee number", kind: "text", initial: "" },
        { name: "workEmail", label: "Work email", kind: "email", initial: "" },
        ...nameFields(),
        { name: "jobTitle", label: "Job title", kind: "text", initial: "" },
        ...orgFields(departments, locations, {}),
        {
          name: "employmentStatus",
          label: "Employment status",
          kind: "select",
          initial: "active",
          options: [
            { value: "active", label: "Active" },
            { value: "on_leave", label: "On leave" },
          ],
        },
      ]}
      submitLabel="Add person"
      page={`/admin/people/new?manager=${managerId}`}
      savedTo={personPage}
      cancelTo="/admin/people"
    />
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
