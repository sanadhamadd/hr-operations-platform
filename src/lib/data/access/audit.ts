import "server-only";

import { ObjectId, type Document } from "mongodb";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { readTimeLimitMs } from "./read-limits";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { PageLinkRefused, ReadRefused } from "./people";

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

export type HistoryPage = { events: AuditEntry[]; next: string | null };

export const maxHistoryLimit = 200;
const maxLinkLength = 1024;

const objectIdPattern = /^[0-9a-f]{24}$/;
const accountIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Replaces every ObjectId in a stored value with its string, so no driver type leaves here. */
function plain(value: unknown): unknown {
  if (value instanceof ObjectId) return String(value);
  if (value instanceof Date || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(plain);
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, plain(inner)]));
}

/** A target as the link records it, or null when its fields are not plain strings. */
const targetKey = (target: unknown) => {
  const { type, id } = (target ?? {}) as { type?: unknown; id?: unknown };
  return typeof type === "string" && typeof id === "string" ? `${type}:${id}` : null;
};

/**
 * Where a history page ended: the last event's time and id, and the targets it was read for. The
 * link is decoded strictly; anything else is PageLinkRefused.
 */
function historyLink(before: unknown, targets: readonly (string | null)[]) {
  if (before === undefined) return null;
  let link: Record<string, unknown> | null = null;
  if (typeof before === "string" && before.length <= maxLinkLength && /^[\w-]+$/.test(before)) {
    try {
      const parsed: unknown = JSON.parse(Buffer.from(before, "base64url").toString("utf8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        link = parsed as Record<string, unknown>;
      }
    } catch {
      link = null;
    }
  }
  if (
    !link ||
    Object.keys(link).sort().join() !== "at,id,targets" ||
    !Number.isSafeInteger(link.at) ||
    typeof link.id !== "string" ||
    !objectIdPattern.test(link.id) ||
    !Array.isArray(link.targets) ||
    !link.targets.every((key) => typeof key === "string")
  ) {
    throw new PageLinkRefused("This page link is not valid; start from the first page.");
  }
  if (JSON.stringify(link.targets) !== JSON.stringify(targets)) {
    throw new PageLinkRefused(
      "This page link belongs to another history; start from the first page.",
    );
  }
  return { at: new Date(link.at as number), id: new ObjectId(link.id) };
}

/**
 * One page of history for one or two targets (a person and their membership), newest first, in
 * one ordering by time and then id, with a link to the next (older) page while there is one. For
 * HR only. Each target's events are read in order from the target_at_id index and merged, so no
 * page sorts in memory. Paging is forward only and not a snapshot: events written after the first
 * page are newer than every link, so they appear only when the history is read from the start.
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
  const keys = targets.map(targetKey);
  const link = historyLink(options.before, keys);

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
    branches.push({
      "target.type": type,
      "target.id": id,
      ...(link
        ? { at: { $lte: link.at }, $or: [{ at: { $lt: link.at } }, { _id: { $lt: link.id } }] }
        : {}),
    });
  }

  const rows = await readAccessData(() =>
    getDatabase()
      .collection<Document>(collections.auditEvents)
      .find(branches.length === 1 ? branches[0]! : { $or: branches }, {
        sort: { at: -1, _id: -1 },
        limit: limit + 1,
        maxTimeMS: readTimeLimitMs,
      })
      .toArray(),
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const next =
    rows.length > limit && last
      ? Buffer.from(
          JSON.stringify({
            at: (last.at as Date).getTime(),
            id: String(last._id),
            targets: keys,
          }),
        ).toString("base64url")
      : null;
  const events = page.map((row) => {
    const { _id, ...rest } = plain(row) as Record<string, unknown>;
    return { id: String(_id), ...rest } as AuditEntry;
  });
  return { events, next };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
