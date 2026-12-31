import "server-only";

import { randomUUID } from "node:crypto";

import { ObjectId, type Document } from "mongodb";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { directoryCollation } from "../internal/migrations/0006-paging-indexes";
import { readTimeLimitMs } from "./read-limits";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { accessLog, failureName } from "../internal/privileged/access-log";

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
    // DataUnavailable too, never a raw error.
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

export type OpenedPersonRecord = { person: PersonView; recordingDown: boolean };

/** The line logged when an opening isn't recorded: fixed words, never an id or an error's text. */
export const recordingDownLine =
  "Access recording failed: a person's record was shown without an access log entry.";

/**
 * HR's read behind the person page and its tabs: the record as getPerson gives it, with the
 * opening recorded in the access log. Only the pages under admin/people/[id] that show the record
 * call it; looking someone up as a manager or a reassignment target uses getPerson, which records
 * nothing. It fails open: the record holds no private content, so when the entry can't be written
 * the record is still shown, a line is logged, and recordingDown tells the page to say so. A person
 * with no record is null, and nothing is recorded.
 */
export async function openPersonRecord(
  caps: Capabilities,
  personId: string,
): Promise<OpenedPersonRecord | null> {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused("Only HR opens a person's record.");
  const person = await getPerson(caps, personId);
  if (!person) return null;
  try {
    await accessLog().recordAccess(
      { personId: caps.personId, authUserId: caps.authUserId, role: caps.role },
      "person",
      person.id,
      person.id,
      { requestId: randomUUID() },
    );
    return { person, recordingDown: false };
  } catch (error) {
    // The fixed line, and the failure's name alone: never its message, an id or the person.
    console.error(recordingDownLine, failureName(error));
    return { person, recordingDown: true };
  }
}

export type DirectoryInclude = "current" | "all";

/**
 * One page of a list. `listChanged` is set, with no people and no next link, when the record the
 * previous page ended on has left this list since: removed, anonymised, or no longer matching the
 * filter. It is an outcome, not a refusal: the caller starts again from the first page.
 */
export type DirectoryPage = { people: PersonView[]; next: string | null; listChanged?: true };

const listChanged = (): DirectoryPage => ({ people: [], next: null, listChanged: true });

/**
 * Where a directory page ended: the phase, the last record's id, and the list it belongs to. It
 * holds no name or other field of the record; the next page reads that record again for its
 * current sort values, so a URL, a log line or a history entry never carries a name.
 */
type DirectoryLink = {
  phase: 1 | 2;
  id: string;
  departmentId: string | null;
  include: DirectoryInclude;
};

const isShortText = (value: unknown) => typeof value === "string" && value.length <= 240;

/**
 * The link's fields when it is one this module made with exactly these keys, else null. Any other
 * key, such as a sort value from an older link, makes it invalid.
 */
function decodeLink(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof value !== "string" || value.length > maxLinkLength || !/^[\w-]+$/.test(value)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    return Object.keys(record).sort().join() === [...keys].sort().join() ? record : null;
  } catch {
    return null;
  }
}

const encodeLink = (link: object) => Buffer.from(JSON.stringify(link)).toString("base64url");

/**
 * The page link encoding, shared with the history read. An object, not exported functions: it
 * reads no data, so it has no place in the access matrix.
 */
export const pageLinks = Object.freeze({ decode: decodeLink, encode: encodeLink });

const isObjectIdText = (value: unknown): value is string =>
  typeof value === "string" && objectIdPattern.test(value);

/** The link in `after`, checked against the list being asked for; null on the first page. */
function directoryLink(
  after: unknown,
  departmentId: string | null,
  include: DirectoryInclude,
): DirectoryLink | null {
  if (after === undefined) return null;
  const link = decodeLink(after, ["departmentId", "id", "include", "phase"]);
  if (
    !link ||
    !(link.phase === 1 || (link.phase === 2 && link.include === "all")) ||
    !isObjectIdText(link.id) ||
    !(link.departmentId === null || isShortText(link.departmentId)) ||
    !(link.include === "current" || link.include === "all")
  ) {
    throw new PageLinkRefused("This page link is not valid; start from the first page.");
  }
  if (link.departmentId !== departmentId || link.include !== include) {
    throw new PageLinkRefused("This page link belongs to another list; start from the first page.");
  }
  return link as DirectoryLink;
}

const nameSort = { "name.family": 1, "name.given": 1, _id: 1 } as const;

/** A named record's current sort values, or null when it has none. */
function nameOf(row: Document | null): { family: string; given: string } | null {
  const name = row?.name as { family?: unknown; given?: unknown } | undefined;
  return typeof name?.family === "string" && typeof name.given === "string"
    ? { family: name.family, given: name.given }
    : null;
}

/** The keyset condition for the records after one with these sort values. */
const afterName = (name: { family: string; given: string }, id: string): Document => ({
  "name.family": { $gte: name.family },
  $or: [
    { "name.family": { $gt: name.family } },
    { "name.family": name.family, "name.given": { $gt: name.given } },
    { "name.family": name.family, "name.given": name.given, _id: { $gt: new ObjectId(id) } },
  ],
});

/** Marks the one-record read that resumes a page, so a profile can tell it from the page read. */
export const pageAnchorComment = "page anchor";

/**
 * The record a link ended on, read again under the list's own filter: its name and whether it is
 * anonymised, nothing else, by _id. Null when it is no longer in the list.
 */
function readAnchor(filter: Document, id: string): Promise<Document | null> {
  return readAccessData(() =>
    getDatabase()
      .collection(collections.people)
      .findOne(
        { ...filter, _id: new ObjectId(id) },
        {
          projection: { "name.family": 1, "name.given": 1, anonymisedAt: 1 },
          comment: pageAnchorComment,
          maxTimeMS: readTimeLimitMs,
        },
      ),
  );
}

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
 * The link holds the phase and the last record's id only. The next page reads that record again
 * under the same filter: a renamed record continues from its new place, and one that has been
 * removed, anonymised (or is no longer anonymised) or no longer matches the filter gives
 * listChanged. Paging is not a snapshot: a record added or renamed between pages can be shown
 * once at its new place or not at all, and nothing here claims a complete list across pages. A
 * malformed link, or one made for another department or include option, is PageLinkRefused.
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

  // The record the previous page ended on, as it is now.
  let anchorName: { family: string; given: string } | null = null;
  if (link) {
    const anchor = await readAnchor(filter, link.id);
    if (!anchor) return listChanged();
    const anonymised = anchor.anonymisedAt !== undefined;
    if (link.phase === 1) {
      anchorName = nameOf(anchor);
      if (anonymised || !anchorName) return listChanged();
    } else if (!anonymised || nameOf(anchor)) {
      return listChanged();
    }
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
        ...(link && anchorName
          ? afterName(anchorName, link.id)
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
  const next =
    rows.length > limit && last
      ? encodeLink({
          phase: last.phase,
          id: String(last.row._id),
          departmentId: departmentKey,
          include,
        })
      : null;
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
 * Where a team page ended: whose team it is and the last report's id, nothing else. It carries no
 * name and no tier: the next page reads that report again for its current sort values, and the
 * tier is decided again from the viewer's capabilities, so a link can never widen what a viewer
 * reads, and a changed role applies from the next page.
 */
type ReportsLink = { personId: string; id: string };

function reportsLink(after: unknown, personId: string): ReportsLink | null {
  if (after === undefined) return null;
  const link = decodeLink(after, ["id", "personId"]);
  if (!link || !isShortText(link.personId) || !isObjectIdText(link.id)) {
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
 * related fields. Leavers are not listed; HR finds them in the directory under "all". The link
 * holds the last report's id only and is resumed as the directory's is: a report who has left
 * this team (or whose id is from another team) gives listChanged, with no record read for the
 * viewer. A malformed link, or one made for another person's team, is PageLinkRefused.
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

  const filter: Document = {
    managerId,
    employmentStatus: { $in: ["active", "on_leave"] },
    anonymisedAt: { $exists: false },
  };
  let anchorName: { family: string; given: string } | null = null;
  if (link) {
    anchorName = nameOf(await readAnchor(filter, link.id));
    if (!anchorName) return listChanged();
  }

  const tier: Tier = caps.isHr ? "full" : "related";
  const rows = await readAccessData(() =>
    getDatabase()
      .collection(collections.people)
      .find(
        { ...filter, ...(link && anchorName ? afterName(anchorName, link.id) : {}) },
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
  const next = rows.length > limit && last ? encodeLink({ personId, id: String(last._id) }) : null;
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
