import type { OrgNames } from "@/components/people/person-list";
import type { AuthorizedViewer } from "@/lib/auth/session";
import { listDepartments, listLocations } from "@/lib/data/access/org";

type Capabilities = AuthorizedViewer["capabilities"];

/** One value of a search parameter; a repeated or missing one counts as absent. */
export function firstValue(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const objectIdPattern = /^[0-9a-f]{24}$/;

/** A department filter as given, or undefined for a malformed one, which falls back to none. */
export const validObjectId = (value: string | undefined) =>
  value !== undefined && objectIdPattern.test(value) ? value : undefined;

/** Department and location names by id, for the rows and the history. */
export async function orgNames(caps: Capabilities): Promise<OrgNames> {
  const [departments, locations] = await Promise.all([listDepartments(caps), listLocations(caps)]);
  return {
    departments: new Map(departments.map((department) => [department.id, department.name])),
    locations: new Map(locations.map((location) => [location.id, location.name])),
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
