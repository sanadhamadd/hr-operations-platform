import "server-only";

import { ObjectId, type Document } from "mongodb";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { readTimeLimitMs } from "./read-limits";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { pageAnchorComment, PageLinkRefused, pageLinks, ReadRefused } from "./people";

/*
 * The change history of a person, a membership, or both in one ordering. Any HR member may read it
 * (owner decision); nobody else may. Events are returned as stored, with every id turned into a
 * string.
 */

export type AuditTarget = { type: "person" | "membership"; id: string };

export type AuditEntry = {
  id: string;
  at: Date;
  action: string;
  actor: Record<string, unknown>;
  target: { type: string; id: string };
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
  requestId: string;
};

/**
 * One page of history. `listChanged` is set, with no events and no next link, when the event the
 * previous page ended on is no longer among these targets' events; the caller starts again.
 */
export type HistoryPage = { events: AuditEntry[]; next: string | null; listChanged?: true };

export const maxHistoryLimit = 200;

const objectIdPattern = /^[0-9a-f]{24}$/;
const accountIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Replaces every ObjectId in a stored value with its string, so no driver type leaves here. */
function plain(value: unknown): unknown {
  if (value instanceof ObjectId) return String(value);
  if (value instanceof Date || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(plain);
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, plain(inner)]));
}

/**
 * Where a history page ended: the last event's id, nothing else. The next page reads that event
 * again, among the targets asked for, for its time; so the link names neither the targets nor the
 * account a membership target is, and a link from another history finds no event here.
 */
function historyLink(before: unknown): ObjectId | null {
  if (before === undefined) return null;
  const link = pageLinks.decode(before, ["id"]);
  if (!link || typeof link.id !== "string" || !objectIdPattern.test(link.id)) {
    throw new PageLinkRefused("This page link is not valid; start from the first page.");
  }
  return new ObjectId(link.id);
}

/**
 * One page of history for one or two targets (a person and their membership), newest first, in
 * one ordering by time and then id, with a link to the next (older) page while there is one. For
 * HR only. Each target's events are read in order from the target_at_id index and merged, so no
 * page sorts in memory. Paging is forward only and not a snapshot: events written after the first
 * page are newer than every link, so they appear only when the history is read from the start.
 * The link holds the last event's id only; when that event is not among these targets' events
 * (removed, or from another history), the result is listChanged. A malformed link is
 * PageLinkRefused.
 */
export async function listHistory(
  caps: Capabilities,
  targets: readonly AuditTarget[],
  options: { limit?: number; before?: string } = {},
): Promise<HistoryPage> {
  assertCapabilities(caps);
  if (!caps.isHr) throw new ReadRefused("Only HR may read change history.");
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxHistoryLimit) {
    throw new ReadRefused(`History returns 1 to ${maxHistoryLimit} events at a time.`);
  }
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > 2) {
    throw new ReadRefused("History is read for one or two targets at a time.");
  }
  const anchorId = historyLink(options.before);

  // Each id is checked and queried as the same plain string, so an object that only looks like an
  // id when converted to a string (with an operator such as $ne inside) never reaches the query.
  const branches: Document[] = [];
  for (const target of targets as readonly unknown[]) {
    const { type, id: rawId } = (target ?? {}) as { type?: unknown; id?: unknown };
    if (typeof rawId !== "string") return { events: [], next: null };
    let id: ObjectId | string;
    if (type === "person" && objectIdPattern.test(rawId)) {
      id = new ObjectId(rawId);
    } else if (type === "membership" && accountIdPattern.test(rawId)) {
      id = rawId;
    } else {
      return { events: [], next: null };
    }
    branches.push({ "target.type": type, "target.id": id });
  }
  // Reached inside each read, so a missing or refused configuration is DataUnavailable too.
  const events = () => getDatabase().collection<Document>(collections.auditEvents);
  const anyTarget = (extra: Document) =>
    branches.length === 1
      ? { ...branches[0]!, ...extra }
      : { $or: branches.map((branch) => ({ ...branch, ...extra })) };

  // The event the previous page ended on, read again among these targets for its time.
  let after: Document = {};
  if (anchorId) {
    const anchor = await readAccessData(() =>
      events().findOne(anyTarget({ _id: anchorId }), {
        projection: { at: 1 },
        comment: pageAnchorComment,
        maxTimeMS: readTimeLimitMs,
      }),
    );
    if (!(anchor?.at instanceof Date)) return { events: [], next: null, listChanged: true };
    after = {
      at: { $lte: anchor.at },
      $and: [{ $or: [{ at: { $lt: anchor.at } }, { _id: { $lt: anchorId } }] }],
    };
  }

  const rows = await readAccessData(() =>
    events()
      .find(anyTarget(after), {
        sort: { at: -1, _id: -1 },
        limit: limit + 1,
        maxTimeMS: readTimeLimitMs,
      })
      .toArray(),
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const next = rows.length > limit && last ? pageLinks.encode({ id: String(last._id) }) : null;
  return {
    events: page.map((row) => {
      const { _id, ...rest } = plain(row) as Record<string, unknown>;
      return { id: String(_id), ...rest } as AuditEntry;
    }),
    next,
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
