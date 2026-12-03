import type { OrgNames } from "@/components/people/person-list";

/** One value of a search parameter; a repeated or missing one counts as absent. */
export function firstValue(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const objectIdPattern = /^[0-9a-f]{24}$/;

/** A department filter as given, or undefined for a malformed one, which falls back to none. */
export const validObjectId = (value: string | undefined) =>
  value !== undefined && objectIdPattern.test(value) ? value : undefined;

type Named = { id: string; name: string };

/**
 * Department and location names by id, for the rows and the history. Each page reads the lists
 * itself, after its own HR check, so this module never reaches the data layer.
 */
export function orgNames([departments, locations]: [Named[], Named[]]): OrgNames {
  return {
    departments: new Map(departments.map((department) => [department.id, department.name])),
    locations: new Map(locations.map((location) => [location.id, location.name])),
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
