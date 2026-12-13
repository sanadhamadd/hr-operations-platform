import "server-only";

import type { LinkedSectionView, Option, SectionOption } from "@/components/faq/labels";
import type { AuthorizedViewer } from "@/lib/auth/session";
import { listDepartments } from "@/lib/data/access/org";
import { getPublishedPolicy, listPublishedPolicies } from "@/lib/data/access/policies";

type Capabilities = AuthorizedViewer["capabilities"];

/** The departments an FAQ may be for, by name. */
export async function departmentOptions(caps: Capabilities): Promise<Option[]> {
  const departments = await listDepartments(caps);
  return departments.map((department) => ({ value: department.id, label: department.name }));
}

/**
 * Every section of every published policy, from each policy's current published version, as
 * "Policy: heading". A section only a draft has is not offered: the service refuses it.
 */
export async function sectionOptions(caps: Capabilities): Promise<SectionOption[]> {
  const policies = await listPublishedPolicies(caps);
  const published = await Promise.all(
    policies.map(async (summary) => ({
      summary,
      policy: await getPublishedPolicy(caps, summary.slug),
    })),
  );
  return published.flatMap(({ summary, policy }) =>
    (policy?.sections ?? []).map((section) => ({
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
