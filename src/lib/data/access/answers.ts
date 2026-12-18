import "server-only";

import { sectionIdPattern } from "../internal/migrations/0010-policies";
import { assertCapabilities, type Capabilities } from "../internal/policy";
import { getFaq } from "./faqs";
import { getPublishedPolicyById, type PublishedPolicy } from "./policies";

/*
 * Evidence answers: an FAQ's own answer and the policy passages it links to, built only from
 * stored, published text, with a citation for each. Nothing here writes, paraphrases or calls a
 * model. Every part is read for the asker in this request through faqs.ts and policies.ts, so an
 * answer never holds an FAQ outside the asker's audiences, a merged FAQ, or a passage from a policy
 * version that is not the current published one. Citations are checked on the server only; one
 * that came from a browser is read again like any other and never trusted as it is.
 */

export type FaqCitation = { kind: "faq"; id: string; version: number };
export type SectionCitation = {
  kind: "policy_section";
  policyId: string;
  versionId: string;
  sectionId: string;
};
export type Citation = FaqCitation | SectionCitation;

/** A section of a policy's current published version, as an answer quotes it. */
export type Passage = {
  policyId: string;
  slug: string;
  title: string;
  versionId: string;
  sectionId: string;
  heading: string;
  body: string;
};

export type Answer = {
  faq: { id: string; version: number; question: string; answer: string };
  passages: Passage[];
  /** The FAQ's citation first, then one per passage, in the same order. */
  citations: Citation[];
};

/** The most citations one check reads; an answer has one FAQ and a handful of sections. */
const citationLimit = 50;
const idShape = /^[0-9a-f]{24}$/;

const sameSection = (citation: SectionCitation, passage: Passage) =>
  citation.policyId === passage.policyId &&
  citation.versionId === passage.versionId &&
  citation.sectionId === passage.sectionId;

/** A citation of the expected shape, copied key by key, or null. */
function citationOf(value: unknown): Citation | null {
  if (typeof value !== "object" || value === null) return null;
  const item = value as Record<string, unknown>;
  if (item.kind === "faq") {
    return typeof item.id === "string" &&
      idShape.test(item.id) &&
      Number.isSafeInteger(item.version) &&
      (item.version as number) >= 1
      ? { kind: "faq", id: item.id, version: item.version as number }
      : null;
  }
  if (item.kind === "policy_section") {
    return typeof item.policyId === "string" &&
      idShape.test(item.policyId) &&
      typeof item.versionId === "string" &&
      idShape.test(item.versionId) &&
      typeof item.sectionId === "string" &&
      sectionIdPattern.test(item.sectionId)
      ? {
          kind: "policy_section",
          policyId: item.policyId,
          versionId: item.versionId,
          sectionId: item.sectionId,
        }
      : null;
  }
  return null;
}

/**
 * The citations that still hold for the asker: an FAQ the asker reads, not merged, at the version
 * cited; a section in the policy's current published version, at the version cited. The rest are
 * dropped, as are malformed ones and any past the first 50. Each policy is read once.
 */
export async function checkCitations(caps: Capabilities, citations: unknown): Promise<Citation[]> {
  assertCapabilities(caps);
  if (!Array.isArray(citations)) return [];
  const policies = new Map<string, Promise<PublishedPolicy | null>>();
  const kept: Citation[] = [];
  for (const value of citations.slice(0, citationLimit)) {
    const citation = citationOf(value);
    if (!citation) continue;
    if (citation.kind === "faq") {
      const faq = await getFaq(caps, citation.id);
      if (faq && faq.redirectedFrom === null && faq.version === citation.version) {
        kept.push(citation);
      }
      continue;
    }
    if (!policies.has(citation.policyId)) {
      policies.set(citation.policyId, getPublishedPolicyById(caps, citation.policyId));
    }
    const policy = await policies.get(citation.policyId)!;
    if (
      policy?.versionId === citation.versionId &&
      policy.sections.some((section) => section.sectionId === citation.sectionId)
    ) {
      kept.push(citation);
    }
  }
  return kept;
}

/**
 * The evidence answer for the FAQ with id `faqId`, or null when the asker cannot read it. A merged
 * FAQ's id leads to the FAQ it was merged into, and the answer cites that one. Each linked section
 * is quoted from its policy's current published version; a section that version no longer has, or
 * a policy with no published version, is left out. The answer's citations are then checked again,
 * and a passage whose citation fails is left out too; if the FAQ's own fails, there is no answer.
 */
export async function buildAnswer(caps: Capabilities, faqId: string): Promise<Answer | null> {
  assertCapabilities(caps);
  const faq = await getFaq(caps, faqId);
  if (!faq) return null;

  const policies = new Map<string, PublishedPolicy | null>();
  const passages: Passage[] = [];
  for (const link of faq.linkedSections) {
    if (!policies.has(link.policyId)) {
      policies.set(link.policyId, await getPublishedPolicyById(caps, link.policyId));
    }
    const policy = policies.get(link.policyId);
    const section = policy?.sections.find((candidate) => candidate.sectionId === link.sectionId);
    if (!policy || !section) continue;
    if (
      passages.some(
        (passage) => passage.policyId === policy.id && passage.sectionId === section.sectionId,
      )
    ) {
      continue;
    }
    passages.push({
      policyId: policy.id,
      slug: policy.slug,
      title: policy.title,
      versionId: policy.versionId,
      sectionId: section.sectionId,
      heading: section.heading,
      body: section.body,
    });
  }

  const cited: Citation[] = [
    { kind: "faq", id: faq.id, version: faq.version },
    ...passages.map((passage): SectionCitation => ({
      kind: "policy_section",
      policyId: passage.policyId,
      versionId: passage.versionId,
      sectionId: passage.sectionId,
    })),
  ];
  const kept = await checkCitations(caps, cited);
  if (!kept.some((citation) => citation.kind === "faq" && citation.id === faq.id)) return null;
  const sections = kept.filter((citation) => citation.kind === "policy_section");
  const checked = passages.filter((passage) =>
    sections.some((citation) => sameSection(citation, passage)),
  );
  return {
    faq: { id: faq.id, version: faq.version, question: faq.question, answer: faq.answer },
    passages: checked,
    citations: [
      kept.find((citation) => citation.kind === "faq")!,
      ...checked.map((passage): SectionCitation => ({
        kind: "policy_section",
        policyId: passage.policyId,
        versionId: passage.versionId,
        sectionId: passage.sectionId,
      })),
    ],
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
