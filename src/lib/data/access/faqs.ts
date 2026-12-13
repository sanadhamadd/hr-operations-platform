import "server-only";

import { ObjectId, type Document } from "mongodb";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { ReadRefused } from "./people";
import { readTimeLimitMs } from "./read-limits";

/*
 * FAQs. A member reads an FAQ only when one of its audiences matches them: "all"; "managers" for a
 * manager; their own department. The "hr" audience matches no one here, since HR members read
 * every FAQ. The filter is part of every query, so an FAQ outside the viewer's audiences is never
 * read from the database at all. Drafts do not exist; a merged FAQ is a redirect to the FAQ it
 * was merged into, followed one hop.
 */

export type LinkedSection = { policyId: string; sectionId: string };

export type Faq = {
  id: string;
  question: string;
  answer: string;
  linkedSections: LinkedSection[];
};

/** An FAQ reached through the id of an FAQ that was merged into it. */
export type ResolvedFaq = Faq & { redirectedFrom: string | null };

export type FaqForEdit = Faq & {
  audiences: string[];
  phrasings: { text: string; addedBy: string; addedAt: Date }[];
  status: "active" | "needs_review" | "merged";
  mergedInto: string | null;
  number: number;
  version: number;
};

export type FaqVersionEntry = {
  id: string;
  number: number;
  kind: string;
  reason: string;
  changedBy: string;
  at: Date;
  question: string;
  answer: string;
  audiences: string[];
  phrasings: string[];
  linkedSections: LinkedSection[];
};

/** An FAQ in HR's list: enough to find it, filter it and see when it last changed. */
export type FaqListing = {
  id: string;
  question: string;
  status: "active" | "needs_review" | "merged";
  audiences: string[];
  number: number;
  updatedAt: Date;
};

/** HR's list filters; a value that is not a status or an audience is ignored. */
export type FaqListFilter = { status?: string; audience?: string };

const statuses = ["active", "needs_review", "merged"];
const namedAudiences = ["all", "managers", "hr"];

const listLimit = 500;
const historyLimit = 200;
const readable = { status: { $in: ["active", "needs_review"] } };
const publicFields = { question: 1, answer: 1, linkedSections: 1 };

const faqs = () => getDatabase().collection(collections.faqs);
const versions = () => getDatabase().collection(collections.faqVersions);

/** The audience condition for the viewer: none for HR, who read every FAQ. */
function audienceFilter(caps: Capabilities): Document {
  assertCapabilities(caps);
  if (caps.isHr) return {};
  const matches = ["all", caps.departmentId];
  if (caps.role === "manager") matches.push("managers");
  return { audiences: { $in: matches } };
}

function faqId(value: unknown): ObjectId | null {
  return typeof value === "string" && /^[0-9a-f]{24}$/.test(value) ? new ObjectId(value) : null;
}

const linksOf = (value: unknown): LinkedSection[] =>
  (Array.isArray(value) ? value : []).map((link: Document) => ({
    policyId: String(link.policyId),
    sectionId: String(link.sectionId),
  }));

const toFaq = (row: Document): Faq => ({
  id: String(row._id),
  question: String(row.question),
  answer: String(row.answer),
  linkedSections: linksOf(row.linkedSections),
});

function assertHr(caps: Capabilities, what: string): void {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused(`Only HR may read ${what}.`);
}

/** The FAQs the viewer may read, by question; merged ones are left out. */
export async function listFaqs(caps: Capabilities): Promise<Faq[]> {
  const audience = audienceFilter(caps);
  const rows = await readAccessData(() =>
    faqs()
      .find(
        { ...readable, ...audience },
        {
          projection: publicFields,
          sort: { question: 1, _id: 1 },
          limit: listLimit,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  return rows.map(toFaq);
}

/** Every FAQ for HR, merged ones included, by question, narrowed by status and audience. */
export async function listFaqsForHr(
  caps: Capabilities,
  filter: FaqListFilter = {},
): Promise<FaqListing[]> {
  assertHr(caps, "the FAQ list");
  const query: Document = {};
  if (typeof filter.status === "string" && statuses.includes(filter.status)) {
    query.status = filter.status;
  }
  const audience = filter.audience;
  if (
    typeof audience === "string" &&
    (namedAudiences.includes(audience) || /^[0-9a-f]{24}$/.test(audience))
  ) {
    query.audiences = audience;
  }
  const rows = await readAccessData(() =>
    faqs()
      .find(query, {
        projection: { question: 1, status: 1, audiences: 1, current: 1, updatedAt: 1 },
        sort: { question: 1, _id: 1 },
        limit: listLimit,
        maxTimeMS: readTimeLimitMs,
      })
      .toArray(),
  );
  return rows.map((row) => ({
    id: String(row._id),
    question: String(row.question),
    status: row.status,
    audiences: (row.audiences as unknown[]).map(String),
    number: Number(row.current.number),
    updatedAt: row.updatedAt as Date,
  }));
}

/**
 * One FAQ the viewer may read, or null. An id of a merged FAQ leads to the FAQ it was merged into,
 * once, and only when the viewer may read that one; redirectedFrom names the id asked for.
 */
export async function getFaq(caps: Capabilities, id: string): Promise<ResolvedFaq | null> {
  const audience = audienceFilter(caps);
  const _id = faqId(id);
  if (!_id) return null;
  const row = await readAccessData(() =>
    faqs().findOne(
      { _id, ...audience },
      { projection: { ...publicFields, status: 1, mergedInto: 1 }, maxTimeMS: readTimeLimitMs },
    ),
  );
  if (!row) return null;
  if (row.status !== "merged") return { ...toFaq(row), redirectedFrom: null };
  const target = await readAccessData(() =>
    faqs().findOne(
      { _id: row.mergedInto, ...readable, ...audience },
      { projection: publicFields, maxTimeMS: readTimeLimitMs },
    ),
  );
  return target ? { ...toFaq(target), redirectedFrom: String(row._id) } : null;
}

/** One FAQ with everything HR edits, merged ones included, or null. */
export async function getFaqForEdit(caps: Capabilities, id: string): Promise<FaqForEdit | null> {
  assertHr(caps, "FAQs for editing");
  const _id = faqId(id);
  if (!_id) return null;
  const row = await readAccessData(() =>
    faqs().findOne(
      { _id },
      {
        projection: {
          ...publicFields,
          audiences: 1,
          phrasings: 1,
          status: 1,
          mergedInto: 1,
          current: 1,
          version: 1,
        },
        maxTimeMS: readTimeLimitMs,
      },
    ),
  );
  if (!row) return null;
  return {
    ...toFaq(row),
    audiences: (row.audiences as unknown[]).map(String),
    phrasings: (row.phrasings as Document[]).map((phrasing) => ({
      text: String(phrasing.text),
      addedBy: String(phrasing.addedBy),
      addedAt: phrasing.addedAt as Date,
    })),
    status: row.status,
    mergedInto: row.mergedInto ? String(row.mergedInto) : null,
    number: Number(row.current.number),
    version: Number(row.version),
  };
}

/** An FAQ's versions, newest first, for HR. */
export async function listFaqVersions(caps: Capabilities, id: string): Promise<FaqVersionEntry[]> {
  assertHr(caps, "FAQ history");
  const _id = faqId(id);
  if (!_id) return [];
  const rows = await readAccessData(() =>
    versions()
      .find(
        { faqId: _id },
        { sort: { number: -1 }, limit: historyLimit, maxTimeMS: readTimeLimitMs },
      )
      .toArray(),
  );
  return rows.map((row) => ({
    id: String(row._id),
    number: Number(row.number),
    kind: String(row.kind),
    reason: String(row.reason),
    changedBy: String(row.changedBy),
    at: row.at as Date,
    question: String(row.snapshot.question),
    answer: String(row.snapshot.answer),
    audiences: (row.snapshot.audiences as unknown[]).map(String),
    phrasings: (row.snapshot.phrasings as Document[]).map((phrasing) => String(phrasing.text)),
    linkedSections: linksOf(row.snapshot.linkedSections),
  }));
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
