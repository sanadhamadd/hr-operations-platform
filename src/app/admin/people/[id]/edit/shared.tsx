import { displayName, type PersonName } from "@/components/people/format";

/*
 * What the edit pages share: when a record may be changed from a form, and the message shown in
 * place of the form when it may not. Nothing here reads data; each page reads after its own HR
 * check and passes the record in, so this module imports nothing from the data layer.
 */

/** The parts of a person record the edit pages decide on. */
type EditedRecord = {
  name?: PersonName;
  anonymisedAt?: Date;
  employmentStatus?: string;
  version?: number;
};

export const noPermission =
  "Changing people needs the people.manage permission, which is granted from the command line.";

/** Why the record cannot be changed from a form, or null when it can. */
export function blockedReason(managesPeople: boolean, person: EditedRecord): string | null {
  if (!managesPeople) return noPermission;
  if (person.anonymisedAt) return "Anonymised records cannot be changed.";
  if (person.employmentStatus === "terminated") return "This person has left. Return them first.";
  if (typeof person.version !== "number") return "This record cannot be changed here.";
  return null;
}

/** The message shown instead of a form, with the way back. */
export function NoForm({ reason, back }: { reason: string; back: string }) {
  return (
    <div role="status">
      <p>{reason}</p>
      <p>
        <a href={back} rel="noreferrer">
          Back
        </a>
      </p>
    </div>
  );
}

export const editTitle = (what: string, person: EditedRecord) => `${what}: ${displayName(person)}`;

/** A stored calendar date (UTC midnight) as a date input's value. */
export function dateValue(value: unknown): string {
  return value instanceof Date && !Number.isNaN(value.getTime())
    ? value.toISOString().slice(0, 10)
    : "";
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
