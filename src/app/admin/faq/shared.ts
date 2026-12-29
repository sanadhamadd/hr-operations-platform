import type { FormOption, LinkedSectionView, Option, SectionOption } from "@/components/faq/labels";
import { clashingTitles } from "@/lib/forms/titles";

/*
 * Shaping for the FAQ pages. Nothing here reads data: each page reads what it shows after its own
 * HR check, and passes the results in.
 */

/**
 * The audiences of an FAQ being merged that the FAQ kept does not reach: after the merge, the
 * merged FAQ's readers see only the kept one, so these lose its wording. "all" reaches everyone.
 */
export function audiencesLost(merged: readonly string[], kept: readonly string[]): string[] {
  if (kept.includes("all")) return [];
  return merged.filter((audience) => !kept.includes(audience));
}

/** The departments an FAQ may be for, by name. */
export function departmentOptions(departments: readonly { id: string; name: string }[]): Option[] {
  return departments.map((department) => ({ value: department.id, label: department.name }));
}

/**
 * The active forms an FAQ may link, by title, valued by id. Two titles that read the same each
 * carry the form's slug, in the label and as its short name, so HR can tell which is which.
 */
export function formOptions(
  forms: readonly { id: string; slug: string; title: string }[],
): FormOption[] {
  const clashes = clashingTitles(forms.map((form) => ({ key: form.id, title: form.title })));
  return forms.map((form) =>
    clashes(form.title)
      ? { value: form.id, label: `${form.title} (${form.slug})`, shortName: form.slug }
      : { value: form.id, label: form.title },
  );
}

/**
 * Every section of every published policy, from each policy's current published version, as
 * "Policy: heading". `published` holds each listed policy's published text, in the same order;
 * a section only a draft has is never offered, since the service refuses it.
 */
export function sectionOptions(
  policies: readonly { id: string; title: string }[],
  published: readonly ({ sections: readonly { sectionId: string; heading: string }[] } | null)[],
): SectionOption[] {
  return policies.flatMap((summary, index) =>
    (published[index]?.sections ?? []).map((section) => ({
      policyId: summary.id,
      sectionId: section.sectionId,
      label: `${summary.title}: ${section.heading}`,
    })),
  );
}

/** An FAQ's links with their labels; one the published policies no longer have gets null. */
export function linkedViews(
  links: readonly { policyId: string; sectionId: string }[],
  options: readonly SectionOption[],
): LinkedSectionView[] {
  return links.map((link) => ({
    policyId: link.policyId,
    sectionId: link.sectionId,
    label:
      options.find(
        (option) => option.policyId === link.policyId && option.sectionId === link.sectionId,
      )?.label ?? null,
  }));
}

/** The first value of a query parameter, if it is a non-empty string. */
export function firstValue(value: string | string[] | undefined): string | undefined {
  const one = Array.isArray(value) ? value[0] : value;
  return typeof one === "string" && one.length > 0 ? one : undefined;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
