/*
 * What the HR people actions return, the fields each one reads, and the words a form shows for
 * each result. Nothing here imports the server, the session or the data layer, so forms can use it
 * (a test keeps it that way).
 */

export type ActionResult =
  | { kind: "ok"; requestId: string; version?: number; personId?: string }
  | { kind: "signed-out" }
  | { kind: "unavailable" }
  | { kind: "second-factor" }
  | { kind: "reauthenticate"; to: string }
  | { kind: "forbidden" }
  | { kind: "invalid"; field?: string; message: string }
  | { kind: "conflict"; message: string }
  | { kind: "not_found" }
  | { kind: "needs_reassignment" }
  | { kind: "revoke_first" }
  | { kind: "last_people_manager" }
  | { kind: "self_change" }
  | { kind: "root_change" }
  | { kind: "busy" }
  | { kind: "account_pending"; requestId: string }
  | { kind: "ban_pending"; requestId: string }
  | { kind: "auth_failed"; requestId: string };

/** The fields each action reads, required first; a field ending in "?" may be left out. */
export const actionFields = {
  createPerson: [
    "employeeNumber",
    "workEmail",
    "givenName",
    "familyName",
    "preferredName?",
    "jobTitle",
    "departmentId",
    "locationId",
    "startDate",
    "managerId",
    "employmentStatus",
  ],
  updateDetails: ["id", "version", "givenName", "familyName", "preferredName?", "jobTitle"],
  updateOrganisation: ["id", "version", "departmentId", "locationId", "startDate"],
  setLeave: ["id", "version", "leave"],
  changeManager: ["id", "version", "managerId"],
  terminate: ["id", "version", "leftOn", "reassignTo?"],
  returnPerson: ["id", "version", "status", "managerId"],
  transferRoot: ["id", "version", "rootVersion"],
  setRole: ["id", "accountId", "version", "role", "reassignTo?"],
  invite: ["id", "role"],
  disable: ["id", "accountId", "version", "reassignTo?"],
  enable: ["id", "accountId", "version"],
} as const satisfies Record<string, readonly string[]>;

export type ActionName = keyof typeof actionFields;

/** Fields Next.js and useActionState add to a submitted form; they are never data. */
const frameworkField = /^\$ACTION_/;

/**
 * The form's fields as plain strings, exactly those `fields` names: an unknown field, a repeated
 * field, a file, or a missing required field gives an invalid result naming it, never its value.
 */
export function readFields(
  form: FormData,
  fields: readonly string[],
): Record<string, string | undefined> | Extract<ActionResult, { kind: "invalid" }> {
  const allowed = new Map(fields.map((field) => [field.replace(/\?$/, ""), field.endsWith("?")]));
  const values: Record<string, string | undefined> = {};
  const seen = new Set<string>();
  for (const [name, value] of form.entries()) {
    if (frameworkField.test(name)) continue;
    if (!allowed.has(name))
      return { kind: "invalid", message: "The form has a field it should not." };
    if (seen.has(name))
      return { kind: "invalid", field: name, message: "This field was sent twice." };
    if (typeof value !== "string") {
      return { kind: "invalid", field: name, message: "This field must be text." };
    }
    seen.add(name);
    values[name] = value.trim() === "" ? undefined : value.trim();
  }
  for (const [name, optional] of allowed) {
    if (!optional && values[name] === undefined) {
      return { kind: "invalid", field: name, message: "This field is required." };
    }
  }
  return values;
}

export const resultMessages: Record<ActionResult["kind"], string> = {
  ok: "Saved.",
  "signed-out": "Your session has ended. Sign in again.",
  unavailable: "The change could not be saved. Try again later.",
  "second-factor": "Enter a code from your authenticator to continue.",
  reauthenticate: "Confirm with a code to make this change, then submit it again.",
  forbidden: "You can no longer change people.",
  invalid: "Check this field.",
  conflict: "This record changed since you opened the form. Reload to see the current values.",
  not_found: "This person or account no longer exists.",
  needs_reassignment: "Choose who their reports move to.",
  revoke_first: "Revoke people.manage from the command line first.",
  last_people_manager: "This is the last member who can manage people, so it cannot be changed.",
  self_change: "You cannot change your own account or record here.",
  root_change:
    "The organisation's root person is changed from the command line or by transferring the root.",
  busy: "Many changes are being made at once. Try again shortly.",
  account_pending:
    "The invitation was sent, but the membership was not written. Run the provisioning create command for this email; it reuses the account.",
  ban_pending:
    "Access is already refused, but ending the account's sessions failed. Run the provisioning disable command for this email.",
  auth_failed:
    "The account service refused the change. Check the person's history before trying again.",
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
