import type { Db, ObjectId } from "mongodb";

import { collections } from "./collections";
import { grantClockToleranceMs } from "./migrations/0009-enrolment-grants";

/*
 * The reads behind a one-time enrolment code, on the application's own login. A grant is spent by
 * its use record (migration 26), which only the people service inserts. Both reads set aside a
 * record dated more than the clock tolerance ahead of `now`: the validators bound a date only from
 * below, so a date ahead is refused here instead.
 */

export type StoredGrant = {
  _id: ObjectId;
  authUserId: string;
  codeHash: string;
  reason: string;
  createdAt: Date;
  allowedUntil: Date;
};

export type StoredUse = { _id: ObjectId; authUserId: string; factorId: string; usedAt: Date };

const latest = { createdAt: -1, _id: -1 } as const;

/** The account's newest grant at `now`, used or not, setting aside any dated ahead. */
export function newestGrant(
  db: Db,
  authUserId: string,
  now: Date,
  maxTimeMS: number,
): Promise<StoredGrant | null> {
  const ahead = new Date(now.getTime() + grantClockToleranceMs);
  return db
    .collection<StoredGrant>(collections.enrolmentGrants)
    .findOne({ authUserId, createdAt: { $lte: ahead } }, { sort: latest, maxTimeMS });
}

/**
 * The account's one counting grant at `now`, or null. Only the newest grant can count, as a newer
 * grant replaces an older one; it counts when it was created after the last reset, is unexpired
 * and has no use record. Whether a code matches it is the caller's check.
 */
export async function countingGrant(
  db: Db,
  authUserId: string,
  now: Date,
  maxTimeMS: number,
): Promise<StoredGrant | null> {
  const [grant, trust] = await Promise.all([
    newestGrant(db, authUserId, now, maxTimeMS),
    db
      .collection<{ _id: string; resetAt?: unknown }>(collections.factorTrust)
      .findOne({ _id: authUserId }, { projection: { resetAt: 1 }, maxTimeMS }),
  ]);
  if (!grant || !(grant.createdAt instanceof Date) || !(grant.allowedUntil instanceof Date)) {
    return null;
  }
  const resetAt = trust?.resetAt;
  if (resetAt instanceof Date && !(grant.createdAt > resetAt)) return null;
  if (!(grant.allowedUntil > now)) return null;
  const used = await db
    .collection<StoredUse>(collections.enrolmentGrantUses)
    .findOne({ _id: grant._id }, { projection: { _id: 1 }, maxTimeMS });
  return used ? null : grant;
}

/**
 * The account's newest use record at `now`, of any age, or null. A use at or before the account's
 * last reset is set aside: the reset ended the enrolment it started.
 */
export async function newestUse(
  db: Db,
  authUserId: string,
  now: Date,
  maxTimeMS: number,
): Promise<StoredUse | null> {
  const ahead = new Date(now.getTime() + grantClockToleranceMs);
  const [use, trust] = await Promise.all([
    db
      .collection<StoredUse>(collections.enrolmentGrantUses)
      .findOne(
        { authUserId, usedAt: { $lte: ahead } },
        { sort: { usedAt: -1, _id: -1 }, maxTimeMS },
      ),
    db
      .collection<{ _id: string; resetAt?: unknown }>(collections.factorTrust)
      .findOne({ _id: authUserId }, { projection: { resetAt: 1 }, maxTimeMS }),
  ]);
  if (!use || !(use.usedAt instanceof Date) || typeof use.factorId !== "string") return null;
  const resetAt = trust?.resetAt;
  return resetAt instanceof Date && !(use.usedAt > resetAt) ? null : use;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
