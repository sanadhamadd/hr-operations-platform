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

/**
 * Every section of the policy. A publish treats them all as stale when the published version it
 * replaces cannot be read: it cannot tell what changed, so it flags every linked FAQ rather than
 * none.
 */
export const everySection = "every-section";

/** The stale section ids, or every section of the policy. */
export type StaleSections = readonly string[] | typeof everySection;

/**
 * What a publish makes stale. With nothing published, nothing; with a published version that
 * cannot be read (`published` null), every section; otherwise the sections the draft changes.
 */
export function staleSections(
  hasPublished: boolean,
  published: readonly Section[] | null,
  draft: readonly Section[],
): StaleSections {
  if (!hasPublished) return [];
  if (!published) return everySection;
  return staleSectionIds(published, draft);
}

/** Whether a publish makes nothing stale. */
export function noneStale(stale: StaleSections): boolean {
  return stale !== everySection && stale.length === 0;
}

/** The FAQs that link one of the policy's stale sections and are not merged. */
export function flaggableFilter(policyId: unknown, stale: StaleSections): Document {
  return {
    status: { $in: ["active", "needs_review"] },
    linkedSections: {
      $elemMatch:
        stale === everySection ? { policyId } : { policyId, sectionId: { $in: [...stale] } },
    },
  };
}

/** Which of an FAQ's links point at one of the policy's stale sections. */
export function staleLinksOf<T extends { policyId: unknown; sectionId: string }>(
  links: readonly T[],
  policyId: { equals(other: unknown): boolean },
  stale: StaleSections,
): T[] {
  return links.filter(
    (link) =>
      policyId.equals(link.policyId) && (stale === everySection || stale.includes(link.sectionId)),
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
