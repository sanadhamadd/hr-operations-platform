import { randomUUID } from "node:crypto";

import { ObjectId, type MongoClient } from "mongodb";

import { readDataConfig } from "../config";
import { createMongoClient } from "../connection";
import { accessSubjects } from "../migrations/0029-suggestions-and-access-events";
import { accessLogHandles } from "./transaction";

/*
 * The access log, and the only module that reads MONGODB_ACCESS_LOG_URL. It records that someone
 * opened another person's record or private words: who, what, whose and when, and never the
 * content. Its login may only insert, so it can neither read the log back nor change an entry, and
 * each entry's id is random, so nobody can claim a future entry's id in advance. Every opening is
 * written; repeats are merged only when the log is read.
 */

/** The access log's database user, as setup.ts creates it; a data test keeps the two equal. */
export const accessLogUser = "hr-access-log";

export type AccessSubject = (typeof accessSubjects)[number];

/**
 * The most an entry may take to write. A slow or half-down log must not hold up the page that
 * records: past this the write counts as failed, so a person's record shows with its banner and
 * private content stays hidden. A write that lands later is only an extra entry.
 */
export const recordLimitMs = 2_000;

/** Thrown when an entry isn't written within the limit. */
export class AccessLogTimeout extends Error {
  constructor() {
    super("The access log entry was not written in time.");
    this.name = "AccessLogTimeout";
  }
}

/**
 * The name of what made a recording fail, for the line logged beside it: never its message or
 * data. A missing connection string ("Error") reads apart from an outage ("MongoServerError",
 * "AccessLogTimeout"), though both show the same banner.
 */
export function failureName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/** Who opened it, as their capabilities say. */
export type Viewer = {
  readonly personId: string;
  readonly authUserId: string;
  readonly role: "employee" | "manager" | "hr";
};

export type AccessLog = {
  /**
   * Records one opening of `ref`, a `what`, whose subject is `subjectPersonId`: a person's record by
   * its object id, with that person as the subject; a request or suggestion by its uuid, with its
   * person as the subject; a question group by its uuid, with no subject (null). One insert,
   * within recordLimitMs; it throws when the entry isn't written in time, and the caller decides
   * what that means for what it shows.
   */
  recordAccess(
    viewer: Viewer,
    what: AccessSubject,
    ref: string,
    subjectPersonId: string | null,
    options: { requestId: string },
  ): Promise<void>;
};

const objectIdPattern = /^[0-9a-f]{24}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const roles = ["employee", "manager", "hr"];

/** The ref's stored form: a person by object id; a request, question group or suggestion by uuid. */
function refOf(what: AccessSubject, ref: string): ObjectId | string {
  if (what === "person") {
    if (!objectIdPattern.test(ref)) throw new TypeError("The ref must be an object id.");
    return new ObjectId(ref);
  }
  if (!uuidPattern.test(ref)) throw new TypeError("The ref must be a uuid.");
  return ref;
}

/**
 * The subject's stored form: a question group has none, since its questions may be several
 * people's; anything else names the one person whose record or words it is.
 */
function subjectOf(what: AccessSubject, subjectPersonId: string | null): ObjectId | null {
  if (what === "question_group") {
    if (subjectPersonId !== null) throw new TypeError("A question group has no subject.");
    return null;
  }
  if (subjectPersonId === null || !objectIdPattern.test(subjectPersonId)) {
    throw new TypeError("The subject must be a person id.");
  }
  return new ObjectId(subjectPersonId);
}

function assertAccessLogClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== accessLogUser || credentials.source !== database) {
    throw new Error("The access log must connect as the access log user of its database.");
  }
}

type Dependencies = {
  client: MongoClient;
  database: string;
  /** The clock; tests set it. */
  now?: () => Date;
  /** The write's limit; tests shorten it. */
  limitMs?: number;
};

export function createAccessLog({
  client,
  database,
  now = () => new Date(),
  limitMs = recordLimitMs,
}: Dependencies): AccessLog {
  assertAccessLogClient(client, database);
  const { accessEvents } = accessLogHandles(client, database);
  return Object.freeze({
    async recordAccess(viewer, what, ref, subjectPersonId, { requestId }) {
      if (!(accessSubjects as readonly string[]).includes(what)) {
        throw new TypeError("The subject kind is not one the access log records.");
      }
      if (
        !objectIdPattern.test(viewer.personId) ||
        !uuidPattern.test(viewer.authUserId) ||
        !roles.includes(viewer.role)
      ) {
        throw new TypeError("The viewer is not a member.");
      }
      if (typeof requestId !== "string" || requestId.length < 1 || requestId.length > 100) {
        throw new TypeError("The request id must be 1 to 100 characters.");
      }
      const insert = accessEvents.insertOne({
        _id: randomUUID(),
        at: now(),
        viewer: {
          personId: new ObjectId(viewer.personId),
          authUserId: viewer.authUserId,
          role: viewer.role,
        },
        subjectPersonId: subjectOf(what, subjectPersonId),
        what,
        ref: refOf(what, ref),
        requestId,
      });
      // A rejection that arrives after the limit has nobody waiting on it: handled here, so it
      // isn't an unhandled rejection.
      insert.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AccessLogTimeout()), limitMs);
      });
      try {
        await Promise.race([insert, late]);
      } finally {
        clearTimeout(timer);
      }
    },
  });
}

let shared: AccessLog | undefined;

/** The access log over its own user's connection, created once per process. */
export function accessLog(env: Record<string, string | undefined> = process.env): AccessLog {
  if (!shared) {
    if (!env.MONGODB_ACCESS_LOG_URL) throw new Error("MONGODB_ACCESS_LOG_URL must be set.");
    const { url, database } = readDataConfig({
      MONGODB_URL: env.MONGODB_ACCESS_LOG_URL,
      MONGODB_DATABASE: env.MONGODB_DATABASE,
    });
    shared = createAccessLog({ client: createMongoClient(url), database });
  }
  return shared;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
