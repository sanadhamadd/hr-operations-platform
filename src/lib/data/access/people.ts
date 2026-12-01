import "server-only";

import { ObjectId, type Document } from "mongodb";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { readTimeLimitMs } from "./read-limits";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";

/*
 * People reads. Every function takes resolved capabilities and decides, from the viewer's own
 * relation to each record, which fields leave the database:
 * - directory: name, job title, department, location and manager, for every signed-in member;
 * - related: also start date, employment status and work email, for the person themself, their
 *   direct manager (a manager or HR member they report to) and HR;
 * - full: also the leaving date and the record version, for the person themself and HR.
 * Leavers and anonymised records are returned to HR only. Fields are listed explicitly, so a
 * field added to the collection later stays hidden until a list here names it.
 */

const directoryFields = ["name", "jobTitle", "departmentId", "locationId", "managerId"] as const;
const relatedFields = [...directoryFields, "startDate", "employmentStatus", "workEmail"] as const;
const fullFields = [...relatedFields, "leftOn", "version"] as const;

type Tier = "directory" | "related" | "full";
const tierFields: Record<Tier, readonly string[]> = {
  directory: directoryFields,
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
  version?: number;
};

/** The viewer may not make this read at all (as opposed to a record they may not see). */
export class ReadRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadRefused";
  }
}

export const maxDirectoryLimit = 200;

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

/** Current people (active or on leave), with directory fields only, sorted by family name. */
export async function listDirectory(
  caps: Capabilities,
  options: { departmentId?: string; limit?: number } = {},
): Promise<PersonView[]> {
  assertCapabilities(caps);
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxDirectoryLimit) {
    throw new ReadRefused(`The directory returns 1 to ${maxDirectoryLimit} people at a time.`);
  }
  const filter: Document = {
    employmentStatus: { $in: ["active", "on_leave"] },
    anonymisedAt: { $exists: false },
  };
  if (options.departmentId !== undefined) {
    const departmentId = toObjectId(options.departmentId);
    if (!departmentId) return [];
    filter.departmentId = departmentId;
  }

  const rows = await readAccessData(() =>
    getDatabase()
      .collection(collections.people)
      .find(filter, {
        projection: projectionOf("directory"),
        sort: { "name.family": 1, "name.given": 1, _id: 1 },
        limit,
        maxTimeMS: readTimeLimitMs,
      })
      .toArray(),
  );
  return rows.map((row) => view(row, "directory"));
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
