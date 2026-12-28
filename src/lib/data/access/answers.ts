import "server-only";

import { sectionIdPattern } from "../internal/migrations/0010-policies";
import { assertCapabilities, type Capabilities } from "../internal/policy";
import { getFaq, type FormLink } from "./faqs";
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
  /** underReview: a policy publish flagged the FAQ for HR to review, so its answer may be out of date. */
  faq: { id: string; version: number; question: string; answer: string; underReview: boolean };
  /** The form the FAQ suggests, read for this asker with the FAQ: active and in their audiences. */
  form: FormLink | null;
  passages: Passage[];
  /** The FAQ's citation first, then one per passage, in the same order. */
  citations: Citation[];
};

/** The most citations one check reads; an answer has one FAQ and a handful of sections. */
const citationLimit = 50;
const idShape = /^[0-9a-f]{24}$/;
/** The most related sections shown for a question no FAQ answers. */
const relatedLimit = 3;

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
 * cited; a section in the policy's current published version, at the version cited. When the
 * list starts with an FAQ's citation, as an answer's does, a section is kept only if that FAQ
 * links it now: an answer never cites a section another FAQ links. The rest are dropped, as are
 * malformed ones and any past the first 50. Each policy is read once.
 */
export async function checkCitations(caps: Capabilities, citations: unknown): Promise<Citation[]> {
  assertCapabilities(caps);
  if (!Array.isArray(citations)) return [];
  const policies = new Map<string, Promise<PublishedPolicy | null>>();
  const kept: Citation[] = [];
  /** The sections the list's leading FAQ links, once it holds; null when the list has no FAQ. */
  let linked: readonly { policyId: string; sectionId: string }[] | null = null;
  for (const [index, value] of citations.slice(0, citationLimit).entries()) {
    const citation = citationOf(value);
    if (!citation) continue;
    if (citation.kind === "faq") {
      const faq = await getFaq(caps, citation.id);
      const holds = faq && faq.redirectedFrom === null && faq.version === citation.version;
      if (holds) kept.push(citation);
      // Only the first entry ties the sections; a lead FAQ that fails ties them to nothing.
      if (index === 0) linked = holds ? faq.linkedSections : [];
      continue;
    }
    if (
      linked &&
      !linked.some(
        (link) => link.policyId === citation.policyId && link.sectionId === citation.sectionId,
      )
    ) {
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

/** A policy section named by its ids, as an FAQ links to it or a match finds it. */
type SectionRef = { policyId: string; sectionId: string };

const citationFor = (passage: Passage): SectionCitation => ({
  kind: "policy_section",
  policyId: passage.policyId,
  versionId: passage.versionId,
  sectionId: passage.sectionId,
});

/**
 * The sections named, quoted from each policy's current published version, without repeats; a
 * section that version lacks, or a policy with none, is left out. Each policy is read once.
 */
async function quoted(caps: Capabilities, refs: readonly SectionRef[]): Promise<Passage[]> {
  const policies = new Map<string, PublishedPolicy | null>();
  const passages: Passage[] = [];
  for (const ref of refs) {
    if (!policies.has(ref.policyId)) {
      policies.set(ref.policyId, await getPublishedPolicyById(caps, ref.policyId));
    }
    const policy = policies.get(ref.policyId);
    const section = policy?.sections.find((candidate) => candidate.sectionId === ref.sectionId);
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
  return passages;
}

/** The passages whose citations `kept` holds, in their order. */
const keptPassages = (passages: readonly Passage[], kept: readonly Citation[]) =>
  passages.filter((passage) =>
    kept.some((citation) => citation.kind === "policy_section" && sameSection(citation, passage)),
  );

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
  const passages = await quoted(caps, faq.linkedSections);
  const kept = await checkCitations(caps, [
    { kind: "faq", id: faq.id, version: faq.version },
    ...passages.map(citationFor),
  ]);
  const own = kept.find((citation) => citation.kind === "faq" && citation.id === faq.id);
  if (!own) return null;
  const checked = keptPassages(passages, kept);
  return {
    faq: {
      id: faq.id,
      version: faq.version,
      question: faq.question,
      answer: faq.answer,
      underReview: faq.underReview === true,
    },
    form: faq.form,
    passages: checked,
    citations: [own, ...checked.map(citationFor)],
  };
}

/**
 * Policy sections related to a question no FAQ answers, as a match names them: each quoted from
 * its policy's current published version, kept only when its citation checks, at most three.
 * Anything not shaped like a section's ids is ignored.
 */
export async function relatedPassages(caps: Capabilities, refs: unknown): Promise<Passage[]> {
  assertCapabilities(caps);
  if (!Array.isArray(refs)) return [];
  const named = refs.slice(0, relatedLimit).flatMap((ref: unknown): SectionRef[] => {
    if (typeof ref !== "object" || ref === null) return [];
    const { policyId, sectionId } = ref as Record<string, unknown>;
    return typeof policyId === "string" &&
      idShape.test(policyId) &&
      typeof sectionId === "string" &&
      sectionIdPattern.test(sectionId)
      ? [{ policyId, sectionId }]
      : [];
  });
  const passages = await quoted(caps, named);
  return keptPassages(passages, await checkCitations(caps, passages.map(citationFor)));
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
