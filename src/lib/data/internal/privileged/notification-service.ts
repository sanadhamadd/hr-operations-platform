import { createHash } from "node:crypto";

import { MongoBulkWriteError, type Document, type MongoClient } from "mongodb";

import { readDataConfig } from "../config";
import { createMongoClient, errorCodes, isServerError } from "../connection";
import type { ActingUser } from "./people-service";
import { noticeHandles } from "./transaction";

/*
 * The writer of read marks, and the only module that reads MONGODB_NOTICES_URL. Its login reads
 * notices and inserts read marks, nothing else: it can't make, change or remove a notice, and it
 * can't read the marks, so marking is an insert whose duplicate means "already read". A notice is
 * found only by its id together with the acting account as its recipient, so someone else's notice
 * answers exactly as a missing one does, and nothing is written for it.
 */

/** The notices database user, as setup.ts creates it; a data test keeps the two equal. */
export const noticesUser = "hr-notices";

/** How many of a person's latest notices "Mark all as read" marks. */
export const markAllLimit = 100;

/** How long one of the service's reads may take. */
const readTimeLimitMs = 2_000;

const noticeIdPattern = /^[0-9a-f]{64}$/;

/** What a notice points to, so the caller can work out its page; never an address. */
export type NoticeTarget = { kind: string; ref: { type: string; id: string } };

export type NotificationService = {
  /**
   * Marks the actor's notice `notificationId` read and returns what it points to. Null, with
   * nothing written, when the id is malformed, the notice has expired, or it is missing or
   * someone else's. A second mark of the same notice changes nothing.
   */
  markRead(actor: ActingUser, notificationId: unknown): Promise<NoticeTarget | null>;
  /** Marks the actor's latest notices read, up to markAllLimit; returns how many were new. */
  markAllRead(actor: ActingUser): Promise<number>;
};

/**
 * A read mark's id: a hash of the notice and its reader, so a mark made for another account can't
 * take the place of the reader's own.
 */
export function readMarkId(notificationId: string, recipientId: string): string {
  return createHash("sha256").update(`${notificationId}\n${recipientId}`).digest("hex");
}

/** True when every failed insert in `error` was a mark that already existed. */
function onlyDuplicates(error: unknown): error is MongoBulkWriteError {
  if (!(error instanceof MongoBulkWriteError)) return false;
  // Thrown for its write errors, a bulk error carries a write-concern failure only in its result:
  // the marks may not have been kept, so it is not counted done. The call is plain on purpose: a
  // driver without it throws, loudly, where an optional call would read as no failure.
  if (error.result.getWriteConcernError()) return false;
  const failures = Array.isArray(error.writeErrors) ? error.writeErrors : [error.writeErrors];
  return (
    failures.length > 0 && failures.every((failure) => failure.code === errorCodes.duplicateKey)
  );
}

/** Refuses a client that is not authenticated as the notices user of `database`. */
function assertNoticesClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== noticesUser || credentials.source !== database) {
    throw new Error("The notification service must connect as the notices user of its database.");
  }
}

type Dependencies = {
  client: MongoClient;
  database: string;
  /** The clock; tests set it to read past a notice's expiry. */
  now?: () => Date;
};

export function createNotificationService({
  client,
  database,
  now = () => new Date(),
}: Dependencies): NotificationService {
  assertNoticesClient(client, database);
  const handles = noticeHandles(client, database);
  const notices = () => handles.notifications;
  const reads = () => handles.notificationReads;

  const mark = (notice: Document, recipientId: string, at: Date): Document => ({
    _id: readMarkId(notice._id as string, recipientId),
    notificationId: notice._id,
    recipientId,
    readAt: at,
    // The notice's own expiry, so the mark leaves with it.
    expiresAt: notice.expiresAt,
  });

  return {
    async markRead(actor, notificationId) {
      if (typeof notificationId !== "string" || !noticeIdPattern.test(notificationId)) return null;
      const at = now();
      const notice = await notices().findOne(
        { _id: notificationId as never, recipientId: actor.authUserId, expiresAt: { $gt: at } },
        { projection: { kind: 1, ref: 1, expiresAt: 1 }, maxTimeMS: readTimeLimitMs },
      );
      if (!notice) return null;
      try {
        await reads().insertOne(mark(notice, actor.authUserId, at));
      } catch (error) {
        if (!isServerError(error, errorCodes.duplicateKey)) throw error;
      }
      const ref = notice.ref as { type: string; id: unknown };
      return { kind: notice.kind as string, ref: { type: ref.type, id: String(ref.id) } };
    },

    async markAllRead(actor) {
      const at = now();
      const latest = await notices()
        .find(
          { recipientId: actor.authUserId, expiresAt: { $gt: at } },
          {
            sort: { createdAt: -1 },
            limit: markAllLimit,
            projection: { expiresAt: 1 },
            maxTimeMS: readTimeLimitMs,
          },
        )
        .toArray();
      if (latest.length === 0) return 0;
      try {
        const result = await reads().insertMany(
          latest.map((notice) => mark(notice, actor.authUserId, at)),
          { ordered: false },
        );
        return result.insertedCount;
      } catch (error) {
        if (!onlyDuplicates(error)) throw error;
        return error.insertedCount;
      }
    },
  };
}

let shared: NotificationService | undefined;

/** The service over the notices user's connection, created once per process. */
export function notificationService(
  env: Record<string, string | undefined> = process.env,
): NotificationService {
  if (!shared) {
    if (!env.MONGODB_NOTICES_URL) throw new Error("MONGODB_NOTICES_URL must be set.");
    const { url, database } = readDataConfig({
      MONGODB_URL: env.MONGODB_NOTICES_URL,
      MONGODB_DATABASE: env.MONGODB_DATABASE,
    });
    shared = createNotificationService({ client: createMongoClient(url), database });
  }
  return shared;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
