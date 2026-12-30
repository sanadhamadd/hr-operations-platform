import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { applyMigrations, migrations } from "@/lib/data/internal/migrations";
import {
  maxAskersPerEvent,
  notificationsMigration,
} from "@/lib/data/internal/migrations/0027-notifications";
import { stepDecidedOutcomeMigration } from "@/lib/data/internal/migrations/0028-step-decided-outcome";

import { createTestDatabase, validationFailed, type TestDatabase } from "./support";

/*
 * The notice collections and the notifier's bookkeeping, as the migrations leave them: what each
 * validator takes and refuses, the indexes and their expiry, and the outcome a step_decided event
 * may carry, while events written before it still pass.
 */

let db: TestDatabase;
let root: Db;

beforeAll(async () => {
  db = await createTestDatabase(import.meta.url);
  root = await db.as("root");
});

afterAll(async () => {
  await db.drop();
});

let sequence = 0;
const next = () => (++sequence).toString(16).padStart(12, "0");
const uuid = () => `00000000-0000-4000-8000-${next()}`;
const hash = () => next().padStart(64, "a");
const at = new Date("2026-12-30T10:00:00Z");
const in90Days = new Date(at.getTime() + 90 * 86_400_000);

/** The document without `field`. */
const without = (document: Document, field: string): Document =>
  Object.fromEntries(Object.entries(document).filter(([key]) => key !== field));

const insert = (name: string, document: Document) => root.collection(name).insertOne(document);
const refused = (name: string, document: Document) =>
  expect(insert(name, document)).rejects.toMatchObject(validationFailed);

/** An ObjectId from the server, so the test needs no driver import. */
let oid: () => Promise<unknown>;

beforeAll(async () => {
  await insert(collections.requestEvents, {
    requestRef: uuid(),
    kind: "submitted",
    stepKind: "manager",
    at,
  });
  oid = async () =>
    (
      await root
        .collection(collections.requestEvents)
        .aggregate([{ $limit: 1 }, { $project: { id: { $toObjectId: next().padStart(24, "0") } } }])
        .toArray()
    )[0]!.id;
});

const notice = (overrides: Document = {}): Document => ({
  _id: hash(),
  recipientId: uuid(),
  kind: "request.approved",
  ref: { type: "request", id: uuid() },
  createdAt: at,
  expiresAt: in90Days,
  ...overrides,
});

describe("notifications", () => {
  it("takes a notice whose ref fits its kind", async () => {
    await insert(collections.notifications, notice());
    await insert(collections.notifications, notice({ kind: "request.waiting" }));
    await insert(
      collections.notifications,
      notice({ kind: "question.answered", ref: { type: "faq", id: await oid() } }),
    );
    await insert(
      collections.notifications,
      notice({ kind: "suggestion.rejected", ref: { type: "suggestion", id: uuid() } }),
    );
  });

  it("refuses an extra field, so no text can ride along", async () => {
    await refused(collections.notifications, notice({ text: "Your request was approved" }));
    await refused(
      collections.notifications,
      notice({ ref: { type: "request", id: uuid(), note: "x" } }),
    );
  });

  it("refuses an unknown kind, a ref that doesn't fit the kind, and wrong types", async () => {
    await refused(collections.notifications, notice({ kind: "request.withdrawn" }));
    await refused(
      collections.notifications,
      notice({ kind: "question.answered", ref: { type: "request", id: uuid() } }),
    );
    await refused(
      collections.notifications,
      notice({ kind: "question.answered", ref: { type: "faq", id: uuid() } }),
    );
    await refused(collections.notifications, notice({ ref: { type: "request", id: await oid() } }));
    await refused(collections.notifications, notice({ _id: "not-a-hash" }));
    await refused(collections.notifications, notice({ recipientId: "someone" }));
    await refused(collections.notifications, notice({ expiresAt: "2027-03-30" }));
    await refused(collections.notifications, without(notice(), "createdAt"));
  });
});

const read = (overrides: Document = {}): Document => ({
  _id: hash(),
  notificationId: hash(),
  recipientId: uuid(),
  readAt: at,
  expiresAt: in90Days,
  ...overrides,
});

describe("notificationReads", () => {
  it("takes a read mark, and refuses an extra field or a wrong type", async () => {
    await insert(collections.notificationReads, read());
    await refused(collections.notificationReads, read({ kind: "request.approved" }));
    await refused(collections.notificationReads, read({ notificationId: uuid() }));
    await refused(collections.notificationReads, read({ readAt: true }));
  });
});

const deadLetter = (overrides: Document = {}): Document => ({
  _id: `dead:requestEvents:${next().padStart(24, "0")}:${hash()}`,
  outbox: "requestEvents",
  kind: "step_decided",
  error: "refused",
  at,
  expiresAt: in90Days,
  ...overrides,
});

describe("notifierState", () => {
  it("takes an outbox's place, fresh or followed, a heartbeat and dead letters", async () => {
    await insert(collections.notifierState, {
      _id: "questionEvents",
      resumeToken: null,
      checkedAt: at,
    });
    // Noted before a replay that has not ended: no token, and no passedAt yet.
    await insert(collections.notifierState, {
      _id: "suggestionEvents",
      resumeToken: null,
      startAt: at,
      checkedAt: at,
    });
    await insert(collections.notifierState, {
      _id: "requestEvents",
      resumeToken: { _data: "8263A1" },
      startAt: at,
      passedAt: at,
      maxEventAt: at,
      checkedAt: at,
      gapSeenAt: at,
    });
    await insert(collections.notifierState, { _id: "heartbeat", checkedAt: at });
    await insert(collections.notifierState, deadLetter());
    await insert(collections.notifierState, deadLetter({ redrivenAt: at }));
    // An event that failed before it had recipients: no recipient hash, and no kind it could read.
    const unreadable = without(
      deadLetter({
        _id: `dead:questionEvents:${next().padStart(24, "0")}:event`,
        outbox: "questionEvents",
        error: "unreadable",
      }),
      "kind",
    );
    await insert(collections.notifierState, unreadable);
  });

  it("refuses an extra field and a mix of the three shapes", async () => {
    await refused(collections.notifierState, { _id: "heartbeat", checkedAt: at, note: "x" });
    await refused(collections.notifierState, { _id: "heartbeat", checkedAt: at, passedAt: at });
    await refused(collections.notifierState, { _id: "heartbeat", checkedAt: at, startAt: at });
    await refused(collections.notifierState, deadLetter({ startAt: at }));
    await refused(collections.notifierState, {
      _id: "suggestionEvents",
      resumeToken: null,
      checkedAt: at,
      error: "refused",
    });
    await refused(collections.notifierState, deadLetter({ resumeToken: null }));
    await refused(collections.notifierState, deadLetter({ message: "E11000 duplicate key" }));
  });

  it("refuses wrong kinds of value", async () => {
    await refused(collections.notifierState, {
      _id: "contentEvents",
      resumeToken: null,
      checkedAt: at,
    });
    await refused(collections.notifierState, {
      _id: "requestEvents",
      resumeToken: "token",
      checkedAt: at,
    });
    await refused(collections.notifierState, { _id: "requestEvents", checkedAt: at });
    await refused(collections.notifierState, {
      _id: "requestEvents",
      resumeToken: null,
      startAt: at.toISOString(),
      checkedAt: at,
    });
    await refused(collections.notifierState, deadLetter({ error: "timeout" }));
    await refused(
      collections.notifierState,
      deadLetter({ kind: "Step decided: refused by validator" }),
    );
    await refused(collections.notifierState, deadLetter({ _id: "dead:requestEvents:123:event" }));
    await refused(
      collections.notifierState,
      deadLetter({ _id: `dead:contentEvents:${next().padStart(24, "0")}:event` }),
    );
    await refused(collections.notifierState, without(deadLetter(), "expiresAt"));
  });
});

describe("retentionState", () => {
  it("takes an outbox's removed-up-to time, and refuses anything else", async () => {
    await insert(collections.retentionState, { _id: "requestEvents", removedUpTo: at });
    await refused(collections.retentionState, { _id: "questionEvents", removedUpTo: at, count: 3 });
    await refused(collections.retentionState, { _id: "people", removedUpTo: at });
    await refused(collections.retentionState, { _id: "suggestionEvents", removedUpTo: "today" });
  });
});

describe("questionEvents", () => {
  const event = async (overrides: Document = {}): Promise<Document> => ({
    kind: "group_answered",
    faqRef: await oid(),
    askers: [uuid(), uuid()],
    at,
    ...overrides,
  });

  it("takes up to the most askers one event may name", async () => {
    await insert(collections.questionEvents, await event());
    const askers = Array.from({ length: maxAskersPerEvent }, uuid);
    await insert(collections.questionEvents, await event({ askers }));
  });

  it("refuses an extra field, so no question or group rides along", async () => {
    await refused(collections.questionEvents, await event({ groupId: uuid() }));
    await refused(collections.questionEvents, await event({ question: "Can I carry over leave?" }));
  });

  it("refuses a wrong kind, no askers, too many, the same one twice, or a bad id", async () => {
    await refused(collections.questionEvents, await event({ kind: "group_closed" }));
    await refused(collections.questionEvents, await event({ askers: [] }));
    const tooMany = Array.from({ length: maxAskersPerEvent + 1 }, uuid);
    await refused(collections.questionEvents, await event({ askers: tooMany }));
    const twice = uuid();
    await refused(collections.questionEvents, await event({ askers: [twice, twice] }));
    await refused(collections.questionEvents, await event({ askers: ["someone@example.com"] }));
    await refused(collections.questionEvents, await event({ faqRef: uuid() }));
  });
});

describe("a step_decided event's outcome", () => {
  const event = (overrides: Document = {}): Document => ({
    requestRef: uuid(),
    kind: "step_decided",
    stepKind: "manager",
    at,
    ...overrides,
  });

  it("takes each outcome, and an event written before outcomes existed", async () => {
    for (const outcome of ["approved", "rejected", "skipped", "auto_skipped"]) {
      await insert(collections.requestEvents, event({ outcome }));
    }
    await insert(collections.requestEvents, event());
  });

  it("refuses another outcome, or one on any other kind of event", async () => {
    await refused(collections.requestEvents, event({ outcome: "withdrawn" }));
    await refused(collections.requestEvents, event({ outcome: "moved_to_hr" }));
    await refused(collections.requestEvents, event({ kind: "approved", outcome: "approved" }));
    await refused(collections.requestEvents, event({ kind: "submitted", outcome: "auto_skipped" }));
    await refused(collections.requestEvents, event({ reason: "x" }));
  });
});

/** Each index as [name, key, TTL seconds or null], the _id index left out. */
async function indexes(name: string): Promise<unknown[][]> {
  const list = await root.collection(name).listIndexes().toArray();
  return list
    .filter((index) => index.name !== "_id_")
    .map((index) => [index.name, index.key, index.expireAfterSeconds ?? null]);
}

describe("the indexes", () => {
  it("lists a recipient's notices newest first, and removes them when they expire", async () => {
    expect(await indexes(collections.notifications)).toEqual([
      ["recipientId_newest", { recipientId: 1, createdAt: -1 }, null],
      ["expiresAt_ttl", { expiresAt: 1 }, 0],
    ]);
  });

  it("joins read marks to a recipient's notices, and removes them with the notices", async () => {
    expect(await indexes(collections.notificationReads)).toEqual([
      ["recipientId_notificationId", { recipientId: 1, notificationId: 1 }, null],
      ["expiresAt_ttl", { expiresAt: 1 }, 0],
    ]);
  });

  it("expires dead letters, and nothing else of the notifier's state", async () => {
    expect(await indexes(collections.notifierState)).toEqual([
      ["expiresAt_ttl", { expiresAt: 1 }, 0],
    ]);
  });

  it("removes question events 90 days after they were written", async () => {
    expect(await indexes(collections.questionEvents)).toEqual([["at_ttl", { at: 1 }, 90 * 86_400]]);
    expect(await indexes(collections.retentionState)).toEqual([]);
  });

  it("finds request events by time, and never expires them", async () => {
    expect(await indexes(collections.requestEvents)).toEqual([["at", { at: 1 }, null]]);
  });
});

describe("running the migrations again", () => {
  it("changes nothing and refuses nothing it took before", async () => {
    await expect(applyMigrations(await db.as("admin"), migrations)).resolves.toEqual({
      applied: [],
    });
    await notificationsMigration.up(await db.connectAdmin());
    await stepDecidedOutcomeMigration.up(await db.connectAdmin());
    expect(await indexes(collections.notifications)).toHaveLength(2);
    expect(await indexes(collections.questionEvents)).toHaveLength(1);
    expect(await indexes(collections.requestEvents)).toHaveLength(1);
    // The documents written above still pass the validators, which were set again.
    expect(await root.collection(collections.requestEvents).countDocuments()).toBeGreaterThan(5);
    await insert(collections.notifications, notice());
    await refused(collections.notifications, notice({ text: "x" }));
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
