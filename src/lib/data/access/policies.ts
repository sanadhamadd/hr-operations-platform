import "server-only";

import { ObjectId, type Document } from "mongodb";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { ReadRefused } from "./people";
import { readTimeLimitMs } from "./read-limits";

/*
 * Policies. Every signed-in member reads the published version of each policy; only HR members
 * read drafts and the version history. The published text is the snapshot the policy points at,
 * so a reader never sees a draft and never a version the policy no longer points at.
 */

export type Section = { sectionId: string; heading: string; body: string };

export type PublishedPolicySummary = {
  id: string;
  slug: string;
  title: string;
  number: number;
  publishedAt: Date;
};

export type PublishedPolicy = PublishedPolicySummary & {
  versionId: string;
  changeNote: string;
  sections: Section[];
};

export type PolicyListing = {
  id: string;
  slug: string;
  title: string;
  version: number;
  hasDraft: boolean;
  /** The number of the published version, or null before the first publish. */
  publishedNumber: number | null;
  updatedAt: Date;
};

export type PolicyForEdit = {
  id: string;
  slug: string;
  title: string;
  version: number;
  draft: { title: string; sections: Section[]; updatedBy: string; updatedAt: Date } | null;
  published: { versionId: string; number: number; publishedAt: Date } | null;
};

export type PolicyVersionEntry = {
  id: string;
  number: number;
  title: string;
  changeNote: string;
  publishedBy: string;
  publishedAt: Date;
};

const listLimit = 500;
const historyLimit = 200;
const slugShape = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const policies = () => getDatabase().collection(collections.policies);
const versions = () => getDatabase().collection(collections.policyVersions);

function assertHr(caps: Capabilities, what: string): void {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused(`Only HR may read ${what}.`);
}

/** A policy id from input, or null when it cannot name one (so the read finds nothing). */
function policyId(value: unknown): ObjectId | null {
  return typeof value === "string" && /^[0-9a-f]{24}$/.test(value) ? new ObjectId(value) : null;
}

const sectionsOf = (value: unknown): Section[] =>
  (Array.isArray(value) ? value : []).map((section: Document) => ({
    sectionId: String(section.sectionId),
    heading: String(section.heading),
    body: String(section.body),
  }));

function summary(row: Document): PublishedPolicySummary {
  return {
    id: String(row._id),
    slug: String(row.slug),
    title: String(row.title),
    number: Number(row.published.number),
    publishedAt: row.published.publishedAt as Date,
  };
}

/** Every policy that has a published version, by title. */
export async function listPublishedPolicies(caps: Capabilities): Promise<PublishedPolicySummary[]> {
  assertCapabilities(caps);
  const rows = await readAccessData(() =>
    policies()
      .find(
        { published: { $exists: true } },
        {
          projection: { slug: 1, title: 1, published: 1 },
          sort: { title: 1, _id: 1 },
          limit: listLimit,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  return rows.map(summary);
}

/** The published version a policy points at, read for `policy`, or null when it is not there. */
async function publishedVersionOf(policy: Document): Promise<PublishedPolicy | null> {
  const version = await readAccessData(() =>
    versions().findOne(
      { _id: policy.published.versionId, policyId: policy._id },
      { projection: { title: 1, changeNote: 1, sections: 1 }, maxTimeMS: readTimeLimitMs },
    ),
  );
  if (!version) return null;
  return {
    ...summary(policy),
    title: String(version.title),
    versionId: String(version._id),
    changeNote: String(version.changeNote),
    sections: sectionsOf(version.sections),
  };
}

/** The published version of the policy at `slug`, or null when there is none. */
export async function getPublishedPolicy(
  caps: Capabilities,
  slug: string,
): Promise<PublishedPolicy | null> {
  assertCapabilities(caps);
  if (typeof slug !== "string" || !slugShape.test(slug) || slug.length > 80) return null;
  const policy = await readAccessData(() =>
    policies().findOne(
      { slug, published: { $exists: true } },
      { projection: { slug: 1, title: 1, published: 1 }, maxTimeMS: readTimeLimitMs },
    ),
  );
  return policy ? publishedVersionOf(policy) : null;
}

/**
 * The published version of the policy with id `id`, or null when it has none: the version the
 * policy points at now, so a passage cited from it is never from a version replaced since.
 */
export async function getPublishedPolicyById(
  caps: Capabilities,
  id: string,
): Promise<PublishedPolicy | null> {
  assertCapabilities(caps);
  const _id = policyId(id);
  if (!_id) return null;
  const policy = await readAccessData(() =>
    policies().findOne(
      { _id, published: { $exists: true } },
      { projection: { slug: 1, title: 1, published: 1 }, maxTimeMS: readTimeLimitMs },
    ),
  );
  return policy ? publishedVersionOf(policy) : null;
}

/** Every policy, drafts included, for HR's list. */
export async function listPolicies(caps: Capabilities): Promise<PolicyListing[]> {
  assertHr(caps, "policy drafts");
  const rows = await readAccessData(() =>
    policies()
      .find(
        {},
        {
          projection: {
            slug: 1,
            title: 1,
            version: 1,
            updatedAt: 1,
            "draft.updatedAt": 1,
            published: 1,
          },
          sort: { title: 1, _id: 1 },
          limit: listLimit,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  return rows.map((row) => ({
    id: String(row._id),
    slug: String(row.slug),
    title: String(row.title),
    version: Number(row.version),
    hasDraft: Boolean(row.draft),
    publishedNumber: row.published ? Number(row.published.number) : null,
    updatedAt: row.updatedAt as Date,
  }));
}

/** One policy with its draft, for HR's editor, or null when there is no such policy. */
export async function getPolicyForEdit(
  caps: Capabilities,
  id: string,
): Promise<PolicyForEdit | null> {
  assertHr(caps, "policy drafts");
  const _id = policyId(id);
  if (!_id) return null;
  const row = await readAccessData(() =>
    policies().findOne(
      { _id },
      {
        projection: { slug: 1, title: 1, version: 1, draft: 1, published: 1 },
        maxTimeMS: readTimeLimitMs,
      },
    ),
  );
  if (!row) return null;
  return {
    id: String(row._id),
    slug: String(row.slug),
    title: String(row.title),
    version: Number(row.version),
    draft: row.draft
      ? {
          title: String(row.draft.title),
          sections: sectionsOf(row.draft.sections),
          updatedBy: String(row.draft.updatedBy),
          updatedAt: row.draft.updatedAt as Date,
        }
      : null,
    published: row.published
      ? {
          versionId: String(row.published.versionId),
          number: Number(row.published.number),
          publishedAt: row.published.publishedAt as Date,
        }
      : null,
  };
}

/** A policy's published versions, newest first, for HR. */
export async function listPolicyVersions(
  caps: Capabilities,
  id: string,
): Promise<PolicyVersionEntry[]> {
  assertHr(caps, "policy history");
  const _id = policyId(id);
  if (!_id) return [];
  const rows = await readAccessData(() =>
    versions()
      .find(
        { policyId: _id },
        {
          projection: { number: 1, title: 1, changeNote: 1, publishedBy: 1, publishedAt: 1 },
          sort: { number: -1 },
          limit: historyLimit,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  return rows.map((row) => ({
    id: String(row._id),
    number: Number(row.number),
    title: String(row.title),
    changeNote: String(row.changeNote),
    publishedBy: String(row.publishedBy),
    publishedAt: row.publishedAt as Date,
  }));
}

/** One published version of a policy, as HR reads it in the history. */
export type PolicyVersionView = {
  number: number;
  title: string;
  sections: Section[];
  changeNote: string;
  publishedBy: string;
  publishedAt: Date;
};

/** One published version of a policy by its number, for HR, or null. */
export async function getPolicyVersion(
  caps: Capabilities,
  id: string,
  number: number,
): Promise<PolicyVersionView | null> {
  assertHr(caps, "past policy versions");
  const _id = policyId(id);
  if (!_id || !Number.isSafeInteger(number) || number < 1) return null;
  const row = await readAccessData(() =>
    versions().findOne(
      { policyId: _id, number },
      {
        projection: {
          number: 1,
          title: 1,
          sections: 1,
          changeNote: 1,
          publishedBy: 1,
          publishedAt: 1,
        },
        maxTimeMS: readTimeLimitMs,
      },
    ),
  );
  if (!row) return null;
  return {
    number: Number(row.number),
    title: String(row.title),
    sections: (row.sections as Document[]).map((section) => ({
      sectionId: String(section.sectionId),
      heading: String(section.heading),
      body: String(section.body),
    })),
    changeNote: String(row.changeNote),
    publishedBy: String(row.publishedBy),
    publishedAt: row.publishedAt as Date,
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
