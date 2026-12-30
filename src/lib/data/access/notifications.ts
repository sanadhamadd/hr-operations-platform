import "server-only";

import type { Document } from "mongodb";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import {
  notificationService,
  type NoticeTarget,
} from "../internal/privileged/notification-service";
import { actingUserFor } from "./acting-user";
import { readTimeLimitMs } from "./read-limits";

/*
 * A member's own notices: the latest ones with whether each is read, the unread count for the
 * bell, and marking them read. Every member reads only notices addressed to their own account,
 * HR included; nobody reads another's. A notice holds a kind and what it points to, by id, so
 * nothing read here carries an answer, a reason or a name. A read mark counts only when it names
 * the reader as its recipient, so a mark made for someone else never makes a notice look read.
 * Marking goes through the notification service, whose login can't change a notice.
 */

/** How many notices the list shows; older ones are reached through the pages they point to. */
export const noticeListLimit = 50;

/** How many of the latest notices the unread count looks at; past 99 it is shown as "99+". */
export const unreadWindow = 100;

export type Notice = {
  id: string;
  kind: string;
  ref: { type: string; id: string };
  createdAt: Date;
  read: boolean;
};

const notices = () => getDatabase().collection<Document>(collections.notifications);
const reads = () => getDatabase().collection<Document>(collections.notificationReads);

/** The viewer's latest unexpired notices, newest first, by the recipient's index. */
function latest(caps: Capabilities, limit: number, projection: Document): Promise<Document[]> {
  return readAccessData(() =>
    notices()
      .find(
        { recipientId: caps.authUserId, expiresAt: { $gt: new Date() } },
        { sort: { createdAt: -1 }, limit, projection, maxTimeMS: readTimeLimitMs },
      )
      .toArray(),
  );
}

/** Which of `ids` the viewer has marked read, by their own marks only. */
async function readIds(caps: Capabilities, ids: readonly unknown[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const marks = await readAccessData(() =>
    reads()
      .find(
        { recipientId: caps.authUserId, notificationId: { $in: [...ids] } },
        {
          projection: { _id: 0, notificationId: 1 },
          limit: ids.length,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  return new Set(marks.map((mark) => String(mark.notificationId)));
}

/** The viewer's latest notices, newest first, each with whether they have read it. */
export async function myNotifications(caps: Capabilities): Promise<Notice[]> {
  assertCapabilities(caps);
  const rows = await latest(caps, noticeListLimit, { kind: 1, ref: 1, createdAt: 1 });
  const read = await readIds(
    caps,
    rows.map((row) => row._id),
  );
  return rows.map((row) => {
    const ref = row.ref as { type: string; id: unknown };
    return {
      id: String(row._id),
      kind: row.kind as string,
      ref: { type: ref.type, id: String(ref.id) },
      createdAt: row.createdAt as Date,
      read: read.has(String(row._id)),
    };
  });
}

/** How many of the viewer's latest notices are unread, out of at most unreadWindow. */
export async function unreadCount(caps: Capabilities): Promise<{ unread: number }> {
  assertCapabilities(caps);
  const rows = await latest(caps, unreadWindow, { _id: 1 });
  const read = await readIds(
    caps,
    rows.map((row) => row._id),
  );
  return { unread: rows.length - read.size };
}

/**
 * Marks one of the viewer's notices read and returns what it points to, for the caller to open its
 * current page. Null when it is missing, expired or someone else's; nothing is written then.
 */
export async function markNoticeRead(
  caps: Capabilities,
  notificationId: unknown,
): Promise<NoticeTarget | null> {
  assertCapabilities(caps);
  return readAccessData(() => notificationService().markRead(actingUserFor(caps), notificationId));
}

/** Marks the viewer's latest notices read; returns how many were newly marked. */
export async function markAllNoticesRead(caps: Capabilities): Promise<{ marked: number }> {
  assertCapabilities(caps);
  const marked = await readAccessData(() => notificationService().markAllRead(actingUserFor(caps)));
  return { marked };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
