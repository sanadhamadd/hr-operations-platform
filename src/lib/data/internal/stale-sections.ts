import type { Document } from "mongodb";

/*
 * Which FAQs a policy publish makes stale. Publishing and the impact preview both use these, so the
 * preview lists exactly the FAQs the publish then flags.
 */

type Section = { sectionId: string; heading: string; body: string };

/**
 * The published sections a draft changes: those whose heading or body differ in the draft, and
 * those the draft no longer has, compared by section id. With nothing published, none.
 */
export function staleSectionIds(
  published: readonly Section[] | null,
  draft: readonly Section[],
): string[] {
  if (!published) return [];
  const drafted = new Map(draft.map((section) => [section.sectionId, section]));
  return published
    .filter((section) => {
      const next = drafted.get(section.sectionId);
      return !next || next.heading !== section.heading || next.body !== section.body;
    })
    .map((section) => section.sectionId);
}

/** The FAQs that link one of the policy's stale sections and are not merged. */
export function flaggableFilter(policyId: unknown, sectionIds: readonly string[]): Document {
  return {
    status: { $in: ["active", "needs_review"] },
    linkedSections: { $elemMatch: { policyId, sectionId: { $in: [...sectionIds] } } },
  };
}

/** Which of an FAQ's links point at one of the policy's stale sections. */
export function staleLinksOf<T extends { policyId: unknown; sectionId: string }>(
  links: readonly T[],
  policyId: { equals(other: unknown): boolean },
  sectionIds: readonly string[],
): T[] {
  return links.filter(
    (link) => policyId.equals(link.policyId) && sectionIds.includes(link.sectionId),
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
