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
 * - full: also the leaving date and the record version, for the person themself and HR;
 * - listing: the directory fields with employment status, leaving date and anonymisation date, for
 *   HR's directory, so a leaver or an anonymised record can be told apart from the marker fields.
 * Leavers and anonymised records are returned to HR only. Fields are listed explicitly, so a
 * field added to the collection later stays hidden until a list here names it.
 */

const directoryFields = ["name", "jobTitle", "departmentId", "locationId", "managerId"] as const;
const relatedFields = [...directoryFields, "startDate", "employmentStatus", "workEmail"] as const;
const fullFields = [...relatedFields, "leftOn", "version"] as const;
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
          sort: { "name.family": 1, _id: 1 },
          limit: ids.length,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  return rows.map((row) => view(row, tier));
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
