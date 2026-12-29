import "server-only";

import { ObjectId, type Document } from "mongodb";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import {
  flaggableFilter,
  noneStale,
  staleLinksOf,
  staleSections,
} from "../internal/stale-sections";
import { questionTextRetentionDays } from "../internal/migrations/0017-questions";
import { utcDay } from "../internal/privileged/question-service";
import { banded, type BandedCount } from "../internal/analytics/banding";
import { staleAnswerPipeline } from "../internal/stale-answers";
import { slugPattern } from "@/lib/forms/fields";

import { readerAudiences } from "./audiences";
import { formLinkFor, type FormLink } from "./forms";
import { ReadRefused } from "./people";
import { readTimeLimitMs } from "./read-limits";

/*
 * FAQs. A member reads an FAQ only when one of its audiences matches them, by the rule in
 * audiences.ts that the search shares. The filter is part of every query, so an FAQ outside the viewer's audiences is never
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

/**
 * An FAQ as getFaq reads it: with its version, which a citation names, and, when it was reached
 * through the id of an FAQ merged into it, that id.
 */
export type ResolvedFaq = Faq & {
  version: number;
  /**
   * The form the FAQ suggests, when it is active and the viewer is in its audiences; otherwise
   * null, the same as no link, so the reply never tells a viewer about a form they can't use.
   */
  form: FormLink | null;
  /** True while a policy publish has flagged the FAQ for HR to review: its answer may be out of date. */
  underReview: boolean;
  redirectedFrom: string | null;
};

/** A form an FAQ suggests: its page is /forms/<slug>, built by whoever shows it. */
export type { FormLink };

export type FaqForEdit = Faq & {
  audiences: string[];
  phrasings: { text: string; addedBy: string; addedAt: Date }[];
  status: "active" | "needs_review" | "merged";
  mergedInto: string | null;
  /** While the FAQ needs review: the linked sections a policy publish changed or removed. */
  review: { staleSections: LinkedSection[]; flaggedAt: Date } | null;
  /** The id of the form the FAQ suggests, active or not, or null. */
  linkedForm: string | null;
  number: number;
  version: number;
};

/** A form HR may link an FAQ to: an active form, by its current version's title. */
export type LinkableForm = { id: string; slug: string; title: string };

/** Far more forms than HR keeps; the picker lists at most this many. */
const linkableFormLimit = 500;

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

/**
 * How many recent answers came from an older version of an FAQ: a count only from five up, so a
 * small number cannot point at one person, and "under_5" without a number below that.
 */
export type StaleAnswerCount = BandedCount;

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
const forms = () => getDatabase().collection(collections.forms);

/** The audience condition for the viewer, from the shared rule: none for HR. */
function audienceFilter(caps: Capabilities): Document {
  const audiences = readerAudiences(caps);
  return audiences ? { audiences: { $in: audiences } } : {};
}

function objectIdOf(value: unknown): ObjectId | null {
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
 * `version` is the FAQ's edit count, so a citation can tell when the FAQ has changed since.
 */
export async function getFaq(caps: Capabilities, id: string): Promise<ResolvedFaq | null> {
  const audience = audienceFilter(caps);
  const _id = objectIdOf(id);
  if (!_id) return null;
  const row = await readAccessData(() =>
    faqs().findOne(
      { _id, ...audience },
      {
        projection: { ...publicFields, version: 1, status: 1, mergedInto: 1, linkedForm: 1 },
        maxTimeMS: readTimeLimitMs,
      },
    ),
  );
  if (!row) return null;
  if (row.status !== "merged") {
    return {
      ...toFaq(row),
      version: Number(row.version),
      form: await formLinkFor(caps, row.linkedForm == null ? null : String(row.linkedForm)),
      underReview: row.status === "needs_review",
      redirectedFrom: null,
    };
  }
  const target = await readAccessData(() =>
    faqs().findOne(
      { _id: row.mergedInto, ...readable, ...audience },
      {
        projection: { ...publicFields, version: 1, status: 1, linkedForm: 1 },
        maxTimeMS: readTimeLimitMs,
      },
    ),
  );
  return target
    ? {
        ...toFaq(target),
        version: Number(target.version),
        form: await formLinkFor(caps, target.linkedForm == null ? null : String(target.linkedForm)),
        underReview: target.status === "needs_review",
        redirectedFrom: String(row._id),
      }
    : null;
}

/** One FAQ with everything HR edits, merged ones included, or null. */
export async function getFaqForEdit(caps: Capabilities, id: string): Promise<FaqForEdit | null> {
  assertHr(caps, "FAQs for editing");
  const _id = objectIdOf(id);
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
          review: 1,
          current: 1,
          version: 1,
          linkedForm: 1,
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
    review: row.review
      ? {
          staleSections: linksOf(row.review.staleSections),
          flaggedAt: row.review.flaggedAt as Date,
        }
      : null,
    linkedForm: row.linkedForm == null ? null : String(row.linkedForm),
    number: Number(row.current.number),
    version: Number(row.version),
  };
}

/**
 * The forms HR may link an FAQ to, for the editor's picker: every active form, with its current
 * version's title, by title. HR only; the audiences of each form decide who later sees the link.
 */
export async function listLinkableForms(caps: Capabilities): Promise<LinkableForm[]> {
  assertHr(caps, "forms to link");
  const rows = await readAccessData(() =>
    forms()
      .aggregate(
        [
          { $match: { status: "active" } },
          {
            $lookup: {
              from: collections.formVersions,
              localField: "current.versionId",
              foreignField: "_id",
              as: "version",
            },
          },
          { $unwind: "$version" },
          { $project: { _id: 1, slug: 1, title: "$version.title" } },
          // Sorted before the limit, so a long list is cut at the end of the titles, not anywhere.
          { $sort: { title: 1, _id: 1 } },
          { $limit: linkableFormLimit },
        ],
        // The slug index keeps the read off a collection scan, as the catalog's read does.
        { hint: "slug_unique", maxTimeMS: readTimeLimitMs },
      )
      .toArray(),
  );
  return rows
    .filter((row) => typeof row.slug === "string" && slugPattern.test(row.slug))
    .map((row) => ({ id: String(row._id), slug: row.slug as string, title: String(row.title) }));
}

/** An FAQ's versions, newest first, for HR. */
export async function listFaqVersions(caps: Capabilities, id: string): Promise<FaqVersionEntry[]> {
  assertHr(caps, "FAQ history");
  const _id = objectIdOf(id);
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

/** An FAQ publishing a policy's draft would mark needs_review, with its links that went stale. */
export type FlaggedByPublish = {
  id: string;
  question: string;
  status: "active" | "needs_review";
  staleSections: LinkedSection[];
};

/**
 * The FAQs publishing the policy's saved draft would mark needs_review, by question, for HR. It
 * uses the same check and the same query as the publish, so it lists exactly what the publish
 * would flag if nothing changes meanwhile. A policy never published, or without a draft, flags
 * none.
 */
export async function listFaqsFlaggedByPublish(
  caps: Capabilities,
  policyIdText: string,
): Promise<FlaggedByPublish[]> {
  assertHr(caps, "the impact of publishing");
  const policyId = objectIdOf(policyIdText);
  if (!policyId) return [];
  const policy = await readAccessData(() =>
    getDatabase()
      .collection(collections.policies)
      .findOne(
        { _id: policyId },
        { projection: { draft: 1, published: 1 }, maxTimeMS: readTimeLimitMs },
      ),
  );
  if (!policy?.draft || !policy.published) return [];
  const snapshot = await readAccessData(() =>
    getDatabase()
      .collection(collections.policyVersions)
      .findOne(
        { _id: policy.published.versionId },
        { projection: { sections: 1 }, maxTimeMS: readTimeLimitMs },
      ),
  );
  const stale = staleSections(true, snapshot?.sections ?? null, policy.draft.sections);
  if (noneStale(stale)) return [];
  const rows = await readAccessData(() =>
    faqs()
      .find(flaggableFilter(policyId, stale), {
        projection: { question: 1, status: 1, linkedSections: 1 },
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
    staleSections: linksOf(
      staleLinksOf(row.linkedSections as Document[] as never, policyId, stale),
    ),
  }));
}

/**
 * For HR's FAQ list: per FAQ named, how many questions answered by it in the last 90 days were
 * answered from an older version, by the FAQ version their answer recorded, or from an FAQ merged
 * since. FAQs with none are left out. Answers recorded without citations are not counted. Only
 * the question store's FAQ id, day, outcome and recorded version are read; never who asked.
 */
export async function staleAnswerCounts(
  caps: Capabilities,
  faqIds: readonly string[],
): Promise<Record<string, StaleAnswerCount>> {
  assertHr(caps, "answer counts");
  const ids = (Array.isArray(faqIds) ? faqIds : [])
    .slice(0, listLimit)
    .flatMap((id) => objectIdOf(id) ?? []);
  if (ids.length === 0) return {};
  const since = new Date(utcDay(new Date()).getTime() - questionTextRetentionDays * 86_400_000);
  return readAccessData(async () => {
    const current = await faqs()
      .find(
        { _id: { $in: ids } },
        { projection: { version: 1, status: 1 }, limit: listLimit, maxTimeMS: readTimeLimitMs },
      )
      .toArray();
    const answered = await getDatabase()
      .collection(collections.questions)
      .aggregate(staleAnswerPipeline(ids, since), { maxTimeMS: readTimeLimitMs })
      .toArray();
    const counts = new Map<string, number>();
    for (const faq of current) {
      const stale = answered.filter(
        (row) =>
          String(row._id.faqId) === String(faq._id) &&
          typeof row._id.version === "number" &&
          (faq.status === "merged" || row._id.version < Number(faq.version)),
      );
      const count = stale.reduce((sum, row) => sum + Number(row.count), 0);
      if (count > 0) counts.set(String(faq._id), count);
    }
    // Only FAQs with at least one older answer are counted, so none is left out as zero.
    return Object.fromEntries(
      [...counts].flatMap(([id, count]) => {
        const shown = banded(count);
        return shown ? [[id, shown]] : [];
      }),
    );
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
