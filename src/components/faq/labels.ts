/*
 * The words the FAQ pages use for audiences, statuses and linked sections. Pages work them out on
 * the server and pass plain strings, so the client forms import no data code.
 */

export type Option = { value: string; label: string };

/**
 * A form HR may link. `shortName` is set only when another form's title reads the same, so the
 * two can be told apart: it is the form's slug.
 */
export type FormOption = Option & { shortName?: string };

/** A policy section an FAQ may link to, from the policy's current published version. */
export type SectionOption = { policyId: string; sectionId: string; label: string };

/**
 * The value the form picker posts for "no form". An empty value would be read as left out, which
 * keeps the FAQ's link instead of clearing it.
 */
export const noForm = "none";

/** What the picker shows for a linked form that is retired: members don't see the link. */
export const inactiveForm = "Retired form, not shown to members: choose another or No form";

/** A linked section, with its label, or null when the published policy no longer has it. */
export type LinkedSectionView = { policyId: string; sectionId: string; label: string | null };

export const namedAudiences: readonly Option[] = [
  { value: "all", label: "Everyone" },
  { value: "managers", label: "Managers" },
  { value: "hr", label: "HR" },
];

export const statusWords: Record<"active" | "needs_review" | "merged", string> = {
  active: "Active",
  needs_review: "Needs review",
  merged: "Merged",
};

export const kindWords: Record<string, string> = {
  create: "Created",
  edit: "Edited",
  restore: "Restored",
  merge: "Merged",
  split: "Split",
};

/** The words for an audience: its name, a department's name, or that the department has gone. */
export function audienceWord(value: string, departments: readonly Option[]): string {
  const named = namedAudiences.find((option) => option.value === value);
  if (named) return named.label;
  return (
    departments.find((option) => option.value === value)?.label ??
    "A department that no longer exists"
  );
}

export const missingSection = "No longer in the published policy";

export const linkKey = (link: { policyId: string; sectionId: string }) =>
  `${link.policyId}:${link.sectionId}`;

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
