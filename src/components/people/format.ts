/*
 * Words and labels shared by the HR People pages. Nothing here reads data: the pages pass in what
 * the access layer returned, and these helpers decide what of it is shown.
 */

/** Shown wherever a name would go for a record whose personal details were removed. */
export const anonymisedLabel = "Anonymised record";

export type PersonName = { given: string; family: string; preferred?: string };

/** A person as the pages name them: the anonymised label, or their name. */
export function displayName(person: {
  name?: PersonName;
  anonymisedAt?: Date | string | null;
}): string {
  if (person.anonymisedAt || !person.name) return anonymisedLabel;
  const { given, family, preferred } = person.name;
  return preferred ? `${preferred} ${family} (${given})` : `${given} ${family}`;
}

const statusWords: Record<string, string> = {
  active: "Active",
  on_leave: "On leave",
  terminated: "Left",
};
const roleWords: Record<string, string> = { employee: "Employee", manager: "Manager", hr: "HR" };
const accountStatusWords: Record<string, string> = { active: "Active", disabled: "Disabled" };

const wordFor = (words: Record<string, string>, value: unknown) =>
  typeof value === "string" && Object.hasOwn(words, value) ? words[value] : "Unknown";

export const employmentStatusWord = (value: unknown) => wordFor(statusWords, value);
export const roleWord = (value: unknown) => wordFor(roleWords, value);
export const accountStatusWord = (value: unknown) => wordFor(accountStatusWords, value);

/** A calendar date, as stored (UTC midnight), or "Unknown" for anything else. */
export function formatDate(value: unknown): string {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return "Unknown";
  return date.toISOString().slice(0, 10);
}

/** A moment, to the minute, in UTC. */
export function formatMoment(value: unknown): string {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return "Unknown";
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const personIdPattern = /^[0-9a-f]{24}$/;

/** The page of a person, or null when the id is not a person id. */
export const personPath = (id: unknown): string | null =>
  typeof id === "string" && personIdPattern.test(id) ? `/admin/people/${id}` : null;

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
