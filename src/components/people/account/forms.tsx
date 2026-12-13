"use client";

import {
  changeManagerAction,
  disableAction,
  enableAction,
  inviteAction,
  returnPersonAction,
  setRoleAction,
  terminateAction,
} from "@/app/admin/people/actions";
import type { FieldSpec, FormAction } from "@/components/people/forms/person-form";

import { FreshForm } from "./fresh-form";

/*
 * The forms for the sensitive changes: an account's invitation, role, disabling and enabling, and a
 * person's manager, leaving and return. Each page passes the ids and versions its form needs, the
 * window its change allows (from the service's table) and any person chosen on the page; the
 * action and the service decide everything else.
 */

/**
 * How recent a code each change needs, in seconds, as the notice states it. The service's own table
 * decides; a test keeps these equal to it, since a page may not load the people changes.
 */
export const freshSeconds = {
  changeManager: 300,
  terminate: 300,
  returnPerson: 300,
  setRole: 300,
  invite: 300,
  disable: 300,
  enable: 60,
} as const;

type Fresh = { personId: string; page: string };
type Account = Fresh & { accountId: string; version: number };

const roleOptions = [
  { value: "employee", label: "Employee" },
  { value: "manager", label: "Manager" },
];

const roleField = (initial: string): FieldSpec => ({
  name: "role",
  label: "Role",
  kind: "select",
  initial,
  options: roleOptions,
});

const optional = (name: string, value?: string): Record<string, string> =>
  value ? { [name]: value } : {};

export function InviteForm({ personId, page }: Fresh) {
  return (
    <FreshForm
      action={inviteAction as FormAction}
      name="invite"
      hidden={{ id: personId }}
      fields={[roleField("employee")]}
      submitLabel="Send invitation"
      page={page}
      freshSeconds={freshSeconds.invite}
    />
  );
}

/** Employee or manager only: the hr role is given and taken by the provisioning command line. */
export function RoleForm({
  personId,
  accountId,
  version,
  role,
  reassignTo,
  reassignHref,
  page,
}: Account & { role: string; reassignTo?: string; reassignHref: string }) {
  return (
    <FreshForm
      action={setRoleAction as FormAction}
      name="setRole"
      hidden={{
        id: personId,
        accountId,
        version: String(version),
        ...optional("reassignTo", reassignTo),
      }}
      fields={[roleField(role === "hr" ? "" : role)]}
      submitLabel="Change role"
      page={page}
      freshSeconds={freshSeconds.setRole}
      reassignHref={reassignHref}
    />
  );
}

export function DisableForm({
  personId,
  accountId,
  version,
  reassignTo,
  reassignHref,
  page,
}: Account & { reassignTo?: string; reassignHref: string }) {
  return (
    <FreshForm
      action={disableAction as FormAction}
      name="disable"
      hidden={{
        id: personId,
        accountId,
        version: String(version),
        ...optional("reassignTo", reassignTo),
      }}
      submitLabel="Disable account"
      page={page}
      freshSeconds={freshSeconds.disable}
      confirm="Disabling ends this account's sessions and refuses its sign-ins until it is enabled."
      reassignHref={reassignHref}
    />
  );
}

export function EnableForm({ personId, accountId, version, page }: Account) {
  return (
    <FreshForm
      action={enableAction as FormAction}
      name="enable"
      hidden={{ id: personId, accountId, version: String(version) }}
      submitLabel="Enable account"
      page={page}
      freshSeconds={freshSeconds.enable}
    />
  );
}

export function ManagerForm({
  personId,
  version,
  managerId,
  page,
}: Fresh & { version: number; managerId: string }) {
  return (
    <FreshForm
      action={changeManagerAction as FormAction}
      name="changeManager"
      hidden={{ id: personId, version: String(version), managerId }}
      submitLabel="Change manager"
      page={page}
      freshSeconds={freshSeconds.changeManager}
    />
  );
}

export function TerminateForm({
  personId,
  version,
  reassignTo,
  reassignHref,
  page,
}: Fresh & { version: number; reassignTo?: string; reassignHref: string }) {
  return (
    <FreshForm
      action={terminateAction as FormAction}
      name="terminate"
      hidden={{ id: personId, version: String(version), ...optional("reassignTo", reassignTo) }}
      fields={[{ name: "leftOn", label: "Leaving date", kind: "date", initial: "" }]}
      submitLabel="Record leaving"
      page={page}
      freshSeconds={freshSeconds.terminate}
      confirm="Recording that this person has left disables their account and ends its sessions."
      reassignHref={reassignHref}
    />
  );
}

/** A returning person needs a current manager, chosen on the page before this form is shown. */
export function ReturnForm({
  personId,
  version,
  managerId,
  page,
}: Fresh & { version: number; managerId: string }) {
  return (
    <FreshForm
      action={returnPersonAction as FormAction}
      name="returnPerson"
      hidden={{ id: personId, version: String(version), managerId }}
      fields={[
        {
          name: "status",
          label: "Status on return",
          kind: "select",
          initial: "active",
          options: [
            { value: "active", label: "Active" },
            { value: "on_leave", label: "On leave" },
          ],
        },
      ]}
      submitLabel="Return this person"
      page={page}
      freshSeconds={freshSeconds.returnPerson}
    />
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
