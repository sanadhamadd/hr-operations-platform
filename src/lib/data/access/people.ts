import "server-only";

import { ObjectId, type Document } from "mongodb";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { directoryCollation } from "../internal/migrations/0006-paging-indexes";
import { readTimeLimitMs } from "./read-limits";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";

/*
 * People reads. Every function takes resolved capabilities and decides, from the viewer's own
 * relation to each record, which fields leave the database:
 * - directory: name, job title, department, location and manager, for every signed-in member;
 * - related: also start date, employment status and work email, for the person themself, their
 *   direct manager (a manager or HR member they report to) and HR;
 * - full: also the leaving date, the anonymisation date and the record version, for the person
 *   themself and HR (only HR ever sees an anonymised record, which has no account);
 * - listing: the directory fields with employment status, leaving date and anonymisation date, for
 *   HR's directory, so a leaver or an anonymised record can be told apart from the marker fields.
 * Leavers and anonymised records are returned to HR only. Fields are listed explicitly, so a
 * field added to the collection later stays hidden until a list here names it.
 */

const directoryFields = ["name", "jobTitle", "departmentId", "locationId", "managerId"] as const;
const relatedFields = [...directoryFields, "startDate", "employmentStatus", "workEmail"] as const;
const fullFields = [...relatedFields, "leftOn", "anonymisedAt", "version"] as const;
const listingFields = [...directoryFields, "employmentStatus", "leftOn", "anonymisedAt"] as const;

type Tier = "directory" | "listing" | "related" | "full";
const tierFields: Record<Tier, readonly string[]> = {
  directory: directoryFields,
  listing: listingFields,
  related: relatedFields,
  full: fullFields,
};

export type PersonView = {
  id: string;
  name?: { given: string; family: string; preferred?: string };
  jobTitle?: string;
  departmentId?: string;
  locationId?: string;
  managerId?: string | null;
  startDate?: Date;
  employmentStatus?: "active" | "on_leave" | "terminated";
  workEmail?: string;
  leftOn?: Date;
  anonymisedAt?: Date;
  version?: number;
};

/** The viewer may not make this read at all (as opposed to a record they may not see). */
export class ReadRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadRefused";
  }
}

/**
 * A page link that is malformed, forged or made for another list (another department filter or
 * include option). It is still a refusal, so nothing treats it as data, but it has its own name: a
 * page meets it when a link is stale or edited, and answers by starting again from the first page,
 * not with "access denied".
 */
export class PageLinkRefused extends ReadRefused {
  constructor(message: string) {
    super(message);
    this.name = "PageLinkRefused";
  }
}

export const maxDirectoryLimit = 200;
const maxLinkLength = 1024;

const objectIdPattern = /^[0-9a-f]{24}$/;
const toObjectId = (value: unknown) =>
  typeof value === "string" && objectIdPattern.test(value) ? new ObjectId(value) : null;

const canManage = (caps: Capabilities) => caps.role === "manager" || caps.role === "hr";

/** Builds the view from an explicit field list, with ids as strings. */
function view(person: Document, tier: Tier): PersonView {
  const result: Record<string, unknown> = { id: String(person._id) };
  for (const field of tierFields[tier]) {
    if (!(field in person)) continue;
    const value = person[field];
    result[field] =
      value instanceof ObjectId ? String(value) : field === "name" ? { ...value } : value;
  }
  return result as PersonView;
}

const projectionOf = (tier: Tier) =>
  Object.fromEntries(tierFields[tier].map((field) => [field, 1]));

/**
 * One person as this viewer may see them, or null when the viewer may not see them at all. The
 * projection is chosen before the read, so fields the viewer may not see are never fetched:
 * HR and the person themself read the full record; a manager reads the related fields only when
 * the record names them as its manager (part of the query), and otherwise the directory fields.
 * Leavers and anonymised records are filtered out in the query for everyone but HR.
 */
export async function getPerson(caps: Capabilities, personId: string): Promise<PersonView | null> {
  assertCapabilities(caps);
  const id = toObjectId(personId);
  if (!id) return null;

  const current = caps.isHr
    ? {}
    : { employmentStatus: { $ne: "terminated" }, anonymisedAt: { $exists: false } };
  const read = (tier: Tier, filter: Document = {}) =>
    // The database is reached inside the read, so a missing or refused configuration is
    // DataUnavailable too, never a raw error (D3).
    readAccessData(async () => {
      const person = await getDatabase()
        .collection(collections.people)
        .findOne(
          { _id: id, ...current, ...filter },
          { projection: projectionOf(tier), maxTimeMS: readTimeLimitMs },
        );
      return person ? view(person, tier) : null;
    });

  if (caps.isHr || String(id) === caps.personId) return read("full");
  if (canManage(caps)) {
    const report = await read("related", { managerId: new ObjectId(caps.personId) });
    if (report) return report;
  }
  return read("directory");
}

export type DirectoryInclude = "current" | "all";
export type DirectoryPage = { people: PersonView[]; next: string | null };

/**
 * Where a directory page ended: the last record's sort values and id, and the list it belongs to.
 * The names are ones this viewer was just shown, so the link reveals nothing new; it carries no
 * version or other field, so it cannot be used to learn whether a record changed.
 */
type DirectoryLink =
  | {
      phase: 1;
      family: string;
      given: string;
      id: string;
      departmentId: string | null;
      include: DirectoryInclude;
    }
  | { phase: 2; id: string; departmentId: string | null; include: "all" };

const isShortText = (value: unknown) => typeof value === "string" && value.length <= 240;

/** The link's fields, or null when it is not one this module made. */
function decodeLink(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string" || value.length > maxLinkLength || !/^[\w-]+$/.test(value)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const encodeLink = (link: object) => Buffer.from(JSON.stringify(link)).toString("base64url");

function isDirectoryLink(link: Record<string, unknown>): link is DirectoryLink {
  const keys = Object.keys(link).sort().join();
  const common =
    typeof link.id === "string" &&
    objectIdPattern.test(link.id) &&
    (link.departmentId === null || isShortText(link.departmentId));
  if (link.phase === 1) {
    return (
      common &&
      keys === "departmentId,family,given,id,include,phase" &&
      isShortText(link.family) &&
      isShortText(link.given) &&
      (link.include === "current" || link.include === "all")
    );
  }
  return (
    link.phase === 2 && common && keys === "departmentId,id,include,phase" && link.include === "all"
  );
}

/** The link in `after`, checked against the list being asked for; null on the first page. */
function directoryLink(
  after: unknown,
  departmentId: unknown,
  include: DirectoryInclude,
): DirectoryLink | null {
  if (after === undefined) return null;
  const link = decodeLink(after);
  if (!link || !isDirectoryLink(link)) {
    throw new PageLinkRefused("This page link is not valid; start from the first page.");
  }
  if (link.departmentId !== departmentId || link.include !== include) {
    throw new PageLinkRefused("This page link belongs to another list; start from the first page.");
  }
  return link;
}

const nameSort = { "name.family": 1, "name.given": 1, _id: 1 } as const;

/**
 * One page of the directory, sorted by family name, given name and id under one collation (case
 * and accents compare as people expect), with a link to the next page while there is one.
 *
 * - include "current" (the default): active people and people on leave, for every member.
 * - include "all": also leavers and anonymised records, for HR only.
 * HR reads the listing fields (the directory's with status, leaving and anonymisation dates);
 * everyone else reads the directory fields.
 *
 * The pages run in two phases. Phase 1 holds every named record, in name order. Phase 2 holds the
 * anonymised records, which have no name, in id order, after all named ones; it exists only under
 * "all". Phase 2 reads the null-name range of the same index, so its cost grows with the number of
 * anonymised records in the list, never with the whole collection.
 *
 * Paging is not a snapshot. The next page continues after the last record's sort values, so a
 * record renamed between pages appears at its new place (once, earlier or later), a record added
 * before that point is not shown, and a removed one simply drops out; nothing here claims a
 * complete list across pages. A malformed link, or one made for another department or include
 * option, is PageLinkRefused.
 */
export async function listDirectory(
  caps: Capabilities,
  options: {
    departmentId?: string;
    limit?: number;
    after?: string;
    include?: DirectoryInclude;
  } = {},
): Promise<DirectoryPage> {
  assertCapabilities(caps);
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxDirectoryLimit) {
    throw new ReadRefused(`The directory returns 1 to ${maxDirectoryLimit} people at a time.`);
  }
  const include = options.include ?? "current";
  if (include !== "current" && include !== "all") {
    throw new ReadRefused('The directory lists "current" or "all" people.');
  }
  if (include === "all" && !caps.isHr) {
    throw new ReadRefused("Only HR may list leavers and anonymised records.");
  }
  const departmentKey = options.departmentId ?? null;
  const link = directoryLink(options.after, departmentKey, include);

  const filter: Document =
    include === "current" ? { employmentStatus: { $in: ["active", "on_leave"] } } : {};
  if (departmentKey !== null) {
    const departmentId = toObjectId(departmentKey);
    if (!departmentId) return { people: [], next: null };
    filter.departmentId = departmentId;
  }
  const tier: Tier = caps.isHr ? "listing" : "directory";
  const read = (query: Document, count: number) =>
    readAccessData(() =>
      getDatabase()
        .collection(collections.people)
        .find(query, {
          projection: projectionOf(tier),
          sort: nameSort,
          collation: directoryCollation,
          hint: departmentKey === null ? "name_sort" : "departmentId_name_sort",
          limit: count,
          maxTimeMS: readTimeLimitMs,
        })
        .toArray(),
    );

  // One more than the page, to know whether another page follows.
  const rows: { row: Document; phase: 1 | 2 }[] = [];
  if (link?.phase !== 2) {
    const named = await read(
      {
        ...filter,
        anonymisedAt: { $exists: false },
        ...(link
          ? {
              "name.family": { $gte: link.family },
              $or: [
                { "name.family": { $gt: link.family } },
                { "name.family": link.family, "name.given": { $gt: link.given } },
                {
                  "name.family": link.family,
                  "name.given": link.given,
                  _id: { $gt: new ObjectId(link.id) },
                },
              ],
            }
          : { "name.family": { $type: "string" } }),
      },
      limit + 1,
    );
    rows.push(...named.map((row) => ({ row, phase: 1 as const })));
  }
  if (include === "all" && rows.length <= limit) {
    const nameless = await read(
      {
        ...filter,
        "name.family": null,
        anonymisedAt: { $exists: true },
        ...(link?.phase === 2 ? { _id: { $gt: new ObjectId(link.id) } } : {}),
      },
      limit + 1 - rows.length,
    );
    rows.push(...nameless.map((row) => ({ row, phase: 2 as const })));
  }

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  let next: string | null = null;
  if (rows.length > limit && last) {
    const id = String(last.row._id);
    next = encodeLink(
      last.phase === 1
        ? {
            phase: 1,
            family: String(last.row.name.family),
            given: String(last.row.name.given),
            id,
            departmentId: departmentKey,
            include,
          }
        : { phase: 2, id, departmentId: departmentKey, include },
    );
  }
  return { people: page.map(({ row }) => view(row, tier)), next };
}

/** The viewer's current direct reports, for managers and HR; an employee may not ask. */
export async function listMyTeam(caps: Capabilities): Promise<PersonView[]> {
  assertCapabilities(caps);
  if (!canManage(caps)) throw new ReadRefused("Only managers and HR have a team.");

  const tier: Tier = caps.isHr ? "full" : "related";
  const ids = (await caps.directReportIds()).map((id) => new ObjectId(id));
  if (ids.length === 0) return [];
  const rows = await readAccessData(() =>
    getDatabase()
      .collection(collections.people)
      .find(
        {
          _id: { $in: ids },
          employmentStatus: { $ne: "terminated" },
          anonymisedAt: { $exists: false },
        },
        {
          projection: projectionOf(tier),
          // The same order and collation as listReports and the directory, so a team reads the
          // same way everywhere.
          sort: nameSort,
          collation: directoryCollation,
          limit: ids.length,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  return rows.map((row) => view(row, tier));
}

/**
 * Where a team page ended: the last report's sort values and id, and whose team it is. It carries
 * no tier: the tier is decided again from the viewer's capabilities on every page, so a link can
 * never widen what a viewer reads, and a changed role applies from the next page.
 */
type ReportsLink = { personId: string; family: string; given: string; id: string };

function reportsLink(after: unknown, personId: string): ReportsLink | null {
  if (after === undefined) return null;
  const link = decodeLink(after);
  if (
    !link ||
    Object.keys(link).sort().join() !== "family,given,id,personId" ||
    !isShortText(link.personId) ||
    !isShortText(link.family) ||
    !isShortText(link.given) ||
    typeof link.id !== "string" ||
    !objectIdPattern.test(link.id)
  ) {
    throw new PageLinkRefused("This page link is not valid; start from the first page.");
  }
  if (link.personId !== personId) {
    throw new PageLinkRefused("This page link belongs to another team; start from the first page.");
  }
  return link as ReportsLink;
}

/**
 * One page of a person's current direct reports (active or on leave, not anonymised), in the
 * directory's name order and collation, with a link to the next page while there is one.
 *
 * - HR may ask about anyone and reads the full fields.
 * - A manager may ask about themself only, and reads the related fields, as listMyTeam gives
 *   them; a manager without reports gets an empty page.
 * - Anyone else, or a manager asking about another person, is refused before any read, so the
 *   refusal is the same whether that person exists or not.
 * The reports are the people whose managerId is that person, the relation getPerson uses for the
 * related fields. Leavers are not listed; HR finds them in the directory under "all". Paging is
 * not a snapshot, as for the directory. A malformed link, or one made for another person's team,
 * is PageLinkRefused.
 */
export async function listReports(
  caps: Capabilities,
  personId: string,
  options: { limit?: number; after?: string } = {},
): Promise<DirectoryPage> {
  assertCapabilities(caps);
  const ownTeam = caps.role === "manager" && personId === caps.personId;
  if (!caps.isHr && !ownTeam) {
    throw new ReadRefused("Only HR, or a manager for their own team, may list a person's reports.");
  }
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxDirectoryLimit) {
    throw new ReadRefused(`A team returns 1 to ${maxDirectoryLimit} people at a time.`);
  }
  const link = reportsLink(options.after, personId);
  const managerId = toObjectId(personId);
  if (!managerId) return { people: [], next: null };

  const tier: Tier = caps.isHr ? "full" : "related";
  const rows = await readAccessData(() =>
    getDatabase()
      .collection(collections.people)
      .find(
        {
          managerId,
          employmentStatus: { $in: ["active", "on_leave"] },
          anonymisedAt: { $exists: false },
          ...(link
            ? {
                "name.family": { $gte: link.family },
                $or: [
                  { "name.family": { $gt: link.family } },
                  { "name.family": link.family, "name.given": { $gt: link.given } },
                  {
                    "name.family": link.family,
                    "name.given": link.given,
                    _id: { $gt: new ObjectId(link.id) },
                  },
                ],
              }
            : {}),
        },
        {
          projection: projectionOf(tier),
          sort: nameSort,
          collation: directoryCollation,
          hint: "managerId_name_sort",
          limit: limit + 1,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const next =
    rows.length > limit && last
      ? encodeLink({
          personId,
          family: String(last.name.family),
          given: String(last.name.given),
          id: String(last._id),
        })
      : null;
  return { people: page.map((row) => view(row, tier)), next };
}

/**
 * The account id of a person's membership, for HR only: the membership's own _id (the Supabase
 * account it belongs to), read from the memberships collection, not people.authUserId. Null when
 * the id is malformed or the person has no membership. It is in no tier, so no shared view ever
 * carries it; the history page uses it on the server only, to name the membership's history.
 */
export async function getPersonAccount(
  caps: Capabilities,
  personId: string,
): Promise<{ accountId: string } | null> {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused("Only HR may read a person's account.");
  const id = toObjectId(personId);
  if (!id) return null;
  const membership = await readAccessData(() =>
    getDatabase()
      .collection(collections.memberships)
      .findOne({ personId: id }, { projection: { _id: 1 }, maxTimeMS: readTimeLimitMs }),
  );
  return membership ? { accountId: String(membership._id) } : null;
}

export type MembershipView = {
  accountId: string;
  role: "employee" | "manager" | "hr";
  status: "active" | "disabled";
  version: number;
  /** Whether the account holds people.manage, which only the command line grants or revokes. */
  holdsPeopleManage: boolean;
};

/**
 * A person's membership as HR's people panel needs it, or null when the id is malformed or the
 * person has no membership: its version is the expectedVersion of the next change, and
 * holdsPeopleManage lets the panel say "revoke from the command line first" instead of offering a
 * change that would be refused. HR only (and so only at aal2, since an HR member without a second
 * factor gets no capabilities), refused before any read; no lower tier sees it without a review.
 * The grant is read from permissions by the membership's account id, as the policy module reads it.
 */
export async function getMembership(
  caps: Capabilities,
  personId: string,
): Promise<MembershipView | null> {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused("Only HR may read a person's membership.");
  const id = toObjectId(personId);
  if (!id) return null;
  const membership = await readAccessData(() =>
    getDatabase()
      .collection(collections.memberships)
      .findOne(
        { personId: id },
        { projection: { _id: 1, role: 1, status: 1, version: 1 }, maxTimeMS: readTimeLimitMs },
      ),
  );
  if (!membership) return null;
  const permission = await readAccessData(() =>
    getDatabase()
      .collection<{ _id: string; grants?: unknown }>(collections.permissions)
      .findOne(
        { _id: String(membership._id) },
        { projection: { grants: 1 }, maxTimeMS: readTimeLimitMs },
      ),
  );
  return {
    accountId: String(membership._id),
    role: membership.role,
    status: membership.status,
    version: Number(membership.version),
    holdsPeopleManage:
      Array.isArray(permission?.grants) && permission.grants.includes("people.manage"),
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
