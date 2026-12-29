import { expect } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import {
  RequestServiceError,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";
import { reconcileRequests } from "@/lib/data/internal/reconcile-requests";
import { addressChange, leaveRequest } from "@/lib/forms/samples";

import type { Org } from "./access/fixtures";

/*
 * Requests made through the real request service, for the tests of what happens to them after
 * submit: published forms, a submitted request, what a change wrote, and a people change written
 * as the people service writes one.
 */

export type Member = { authUserId: string; person: Document };
export type Published = { formId: string; versionId: string; hrOnly: boolean };

export const as = (member: { authUserId: string }) => actingUser({ userId: member.authUserId });
export const http = { requestId: "req-request" };

/** Publishes a sample form (manager then HR, or HR alone) open to everyone. */
export async function publish(root: Db, org: Org, at: Date, hrOnly = false): Promise<Published> {
  const definition = hrOnly ? addressChange : leaveRequest;
  const formId = org.newId();
  const versionId = org.newId();
  await root.collection(collections.formVersions).insertOne({
    _id: versionId,
    formId,
    number: 1,
    title: definition.title,
    description: definition.description,
    audiences: ["all"],
    chain: [...definition.chain],
    fields: structuredClone(definition.fields),
    publishedAt: at,
  } as Document);
  await root.collection(collections.forms).insertOne({
    _id: formId,
    slug: `form-${String(formId)}`,
    status: "active",
    current: { versionId, number: 1 },
    createdAt: at,
    updatedAt: at,
  } as Document);
  return { formId: String(formId), versionId: String(versionId), hrOnly };
}

/** Answers that pass each sample form, for a clock in March 2027. */
const answersFor = (form: Published) =>
  form.hrOnly
    ? {
        line1: "1 Example Street",
        city: "Madrid",
        postcode: "28001",
        country: "Spain",
        effectiveFrom: "2027-03-15",
        confirmed: true,
      }
    : { leaveType: "annual", dates: { start: "2027-03-10", end: "2027-03-12" } };

/** Saves and submits a draft for `member` on `form`, and returns the request's id. */
export async function requestOf(
  service: RequestService,
  root: Db,
  member: Member,
  form: Published,
): Promise<string> {
  await service.saveDraft(as(member), {
    formId: form.formId,
    formVersionId: form.versionId,
    values: answersFor(form),
    version: null,
  });
  const ObjectIdClass = (member.person._id as object).constructor as new (hex: string) => unknown;
  const draft = await root
    .collection<Document>(collections.requestDrafts)
    .findOne({ ownerId: member.authUserId, formId: new ObjectIdClass(form.formId) });
  const { requestId } = await service.submit(
    as(member),
    { formId: form.formId, submitKey: String(draft!.submitKey), version: Number(draft!.version) },
    http,
  );
  return requestId;
}

export const requestDoc = (root: Db, id: string) =>
  root.collection<Document>(collections.requests).findOne({ _id: id as never });

/** What changes after submit wrote for a request: decisions, notes, audit events, outbox events. */
export async function written(root: Db, requestId: string) {
  return {
    decisions: await root
      .collection(collections.requestDecisions)
      .countDocuments({ requestId, deciderId: { $ne: null } }),
    notes: await root.collection(collections.requestNotes).countDocuments({ requestId }),
    audits: await root.collection(collections.auditEvents).countDocuments({
      "target.id": requestId,
      action: { $ne: "requests.submitted" },
    }),
    events: await root
      .collection(collections.requestEvents)
      .countDocuments({ requestRef: requestId, kind: { $ne: "submitted" } }),
  };
}

/** Expects `work` to be refused with `code`, and returns the refusal. */
export async function refused(work: Promise<unknown>, code: RequestServiceError["code"]) {
  const error = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(RequestServiceError);
  expect((error as RequestServiceError).code).toBe(code);
  return error as RequestServiceError;
}

export const codeOf = (result: PromiseSettledResult<unknown>) =>
  result.status === "fulfilled" ? "ok" : (result.reason as RequestServiceError).code;

/**
 * A people change as the people service makes one: `change` and the guard touches in one
 * transaction, retried on a write conflict. Returns whether the step-0 decision of `requestId`
 * existed in the attempt that committed, which tells which of the two came first.
 */
export async function peopleChange(
  root: Db,
  requestId: string,
  guards: string[],
  change: (session: unknown) => Promise<void>,
): Promise<boolean> {
  const session = root.client.startSession();
  let sawDecision = false;
  try {
    await session.withTransaction(async () => {
      sawDecision =
        (await root
          .collection(collections.requestDecisions)
          .countDocuments({ requestId, stepIndex: 0 }, { session })) > 0;
      await change(session);
      for (const guard of guards) {
        await root
          .collection(collections.orgGuards)
          .updateOne(
            { _id: guard } as Document,
            { $inc: { version: 1 }, $set: { updatedAt: new Date() } },
            { session },
          );
      }
    });
  } finally {
    await session.endSession();
  }
  return sawDecision;
}

/** The most rounds a race runs, and the highest its delay ceiling goes. */
export const maxRounds = 60;
export const maxCeiling = 2_560;
/** A race's timeout: every round at the highest delay, with a second for each round's own work. */
export const raceTimeout = maxRounds * (maxCeiling + 1_000);

/**
 * Spaces the two sides of a race so that each commits first in some rounds, however fast or slow
 * the runner. The change being raced starts late by a delay cycled over the rounds, from none up to
 * a ceiling; while the action keeps losing, the ceiling doubles, up to 2.56 s. At least 20 rounds
 * run, and up to 60 until both orders have happened, which the test then checks: a race that saw
 * only one order would prove only one.
 */
export function stagger() {
  let ceiling = 40;
  let losses = 0;
  const orders = new Set<boolean>();
  return {
    orders,
    more: (round: number) => round < 20 || (orders.size < 2 && round < maxRounds),
    late<T>(round: number, work: () => Promise<T>): Promise<T> {
      const ms = ceiling * [0, 0.05, 0.125, 0.25, 0.5, 1][round % 6]!;
      return new Promise((resolve) => setTimeout(resolve, ms)).then(work);
    },
    /** Records which side committed first: true when the action did. */
    saw(actionFirst: boolean) {
      orders.add(actionFirst);
      losses = actionFirst ? 0 : losses + 1;
      if (losses >= 6 && ceiling < maxCeiling) {
        ceiling *= 2;
        losses = 0;
      }
    },
  };
}

/**
 * Expects every request in the database to be backed by its decisions and audit events. The check
 * runs through a recording handle and must make no write call: it signs in as the migration user,
 * which the database lets write, so this recording and its source pin are what keep it a reader.
 */
export async function expectReconciled(admin: Db) {
  const calls: Call[] = [];
  expect(await reconcileRequests(recording(admin, calls))).toEqual([]);
  expect(calls).toEqual([]);
}

/** A call that writes, or could, recorded by `recording`. */
export type Call = { collection: string | null; method: string; args: unknown[] };

/** The collection methods that write, or start a write. */
const collectionWrites = new Set([
  "insertOne",
  "insertMany",
  "updateOne",
  "updateMany",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "findOneAndUpdate",
  "findOneAndReplace",
  "findOneAndDelete",
  "bulkWrite",
  "initializeOrderedBulkOp",
  "initializeUnorderedBulkOp",
  "drop",
  "rename",
  "createIndex",
  "createIndexes",
  "dropIndex",
  "dropIndexes",
]);

/** The database methods that write, or can run any command. */
const databaseWrites = new Set([
  "command",
  "runCursorCommand",
  "admin",
  "dropDatabase",
  "dropCollection",
  "createCollection",
  "renameCollection",
  "createIndex",
]);

/** An aggregation that writes its result: a $merge or $out stage. */
const writesResult = (pipeline: unknown) =>
  Array.isArray(pipeline) &&
  pipeline.some(
    (stage) =>
      typeof stage === "object" && stage !== null && ("$merge" in stage || "$out" in stage),
  );

/**
 * `target`, recording every call that writes or could: the write methods of its collections, an
 * aggregation with a $merge or $out stage, and any database command or collection change. Each is
 * still made, so a test can check both what was recorded and what the database holds.
 */
export function recording(target: Db, calls: Call[]): Db {
  const record =
    (collection: string | null, method: string, value: unknown, self: object) =>
    (...args: unknown[]) => {
      calls.push({ collection, method, args });
      return (value as (...a: unknown[]) => unknown).apply(self, args);
    };
  return new Proxy(target, {
    get(db, property, receiver) {
      const value = Reflect.get(db, property, receiver) as unknown;
      if (typeof property !== "string") return value;
      if (databaseWrites.has(property)) return record(null, property, value, db);
      if (property !== "collection") return value;
      return (name: string, ...rest: unknown[]) => {
        const collection = (db.collection as (...a: unknown[]) => object)(name, ...rest);
        return new Proxy(collection, {
          get(inner, method, innerReceiver) {
            const member = Reflect.get(inner, method, innerReceiver) as unknown;
            if (typeof method !== "string") return member;
            if (collectionWrites.has(method)) return record(name, method, member, inner);
            if (method === "aggregate") {
              return (pipeline: unknown, ...more: unknown[]) => {
                if (writesResult(pipeline))
                  calls.push({ collection: name, method, args: [pipeline] });
                return (member as (...a: unknown[]) => unknown).apply(inner, [pipeline, ...more]);
              };
            }
            return member;
          },
        });
      };
    },
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
