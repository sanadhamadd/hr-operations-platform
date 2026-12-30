import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { applyMigrations, migrations } from "@/lib/data/internal/migrations";
import {
  suggestionLimits,
  suggestionsAndAccessEventsMigration,
} from "@/lib/data/internal/migrations/0029-suggestions-and-access-events";

import { createTestDatabase, validationFailed, type TestDatabase } from "./support";

/*
 * The FAQ suggestion collections, the suggestion outbox and the access log, as the migration
 * leaves them: what each validator takes and refuses, the one-waiting-suggestion rule, the indexes
 * and their expiry, and the audit target a suggestion decision names.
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

const insert = (name: string, document: Document) => root.collection(name).insertOne(document);
/** `document` without `field`. */
const without = (document: Document, field: string): Document =>
  Object.fromEntries(Object.entries(document).filter(([key]) => key !== field));

const refused = (name: string, document: Document) =>
  expect(insert(name, document)).rejects.toMatchObject(validationFailed);

/** An ObjectId from the server, so the test needs no driver import. */
let oid: () => Promise<unknown>;

beforeAll(async () => {
  await insert(collections.suggestionCounts, { _id: hash(), count: 1, expiresAt: in90Days });
  oid = async () =>
    (
      await root
        .collection(collections.suggestionCounts)
        .aggregate([{ $limit: 1 }, { $project: { id: { $toObjectId: next().padStart(24, "0") } } }])
        .toArray()
    )[0]!.id;
});

const suggestion = async (overrides: Document = {}): Promise<Document> => ({
  _id: uuid(),
  faqId: await oid(),
  faqVersionNumber: 3,
  authUserId: uuid(),
  personId: await oid(),
  attempt: 0,
  state: "pending",
  createdAt: at,
  expiresAt: in90Days,
  ...overrides,
});

const decision = async () => ({
  decidedAt: at,
  decidedBy: { personId: await oid(), authUserId: uuid() },
});

describe("faqSuggestions", () => {
  it("takes a waiting suggestion, an approved one with the version it made, and a rejected one", async () => {
    await insert(collections.faqSuggestions, await suggestion());
    await insert(
      collections.faqSuggestions,
      await suggestion({ state: "approved", ...(await decision()), faqVersionAfter: 4 }),
    );
    await insert(
      collections.faqSuggestions,
      await suggestion({ state: "rejected", ...(await decision()) }),
    );
  });

  it("refuses an extra field, so no words ride along with the outline", async () => {
    await refused(collections.faqSuggestions, await suggestion({ reason: "x" }));
    await refused(collections.faqSuggestions, await suggestion({ name: "x" }));
  });

  it("refuses a decision that doesn't fit the state", async () => {
    const decided = await decision();
    // Waiting, but already decided, or naming a version.
    await refused(collections.faqSuggestions, await suggestion(decided));
    await refused(collections.faqSuggestions, await suggestion({ decidedAt: at }));
    await refused(collections.faqSuggestions, await suggestion({ faqVersionAfter: 4 }));
    // Approved without the version it made, or with no decider.
    await refused(collections.faqSuggestions, await suggestion({ state: "approved", ...decided }));
    await refused(
      collections.faqSuggestions,
      await suggestion({ state: "approved", decidedAt: at, faqVersionAfter: 4 }),
    );
    // Rejected, but naming a version.
    await refused(
      collections.faqSuggestions,
      await suggestion({ state: "rejected", ...decided, faqVersionAfter: 4 }),
    );
    await refused(collections.faqSuggestions, await suggestion({ state: "withdrawn" }));
  });

  it("refuses wrong kinds of value", async () => {
    await refused(collections.faqSuggestions, await suggestion({ _id: "not-a-uuid" }));
    await refused(collections.faqSuggestions, await suggestion({ faqId: "a".repeat(24) }));
    await refused(collections.faqSuggestions, await suggestion({ faqVersionNumber: 0 }));
    await refused(collections.faqSuggestions, await suggestion({ faqVersionNumber: 1.5 }));
    await refused(collections.faqSuggestions, await suggestion({ personId: uuid() }));
    await refused(collections.faqSuggestions, await suggestion({ attempt: -1 }));
    await refused(collections.faqSuggestions, await suggestion({ attempt: 0.5 }));
    await refused(collections.faqSuggestions, without(await suggestion(), "attempt"));
    await refused(collections.faqSuggestions, await suggestion({ expiresAt: "2027-03-30" }));
    const { decidedBy } = await decision();
    await refused(
      collections.faqSuggestions,
      await suggestion({
        state: "rejected",
        decidedAt: at,
        decidedBy: { ...decidedBy, name: "x" },
      }),
    );
  });

  it("takes one outline per person, FAQ and attempt, whatever the state", async () => {
    const mine = await suggestion();
    await insert(collections.faqSuggestions, mine);
    const same = { authUserId: mine.authUserId, faqId: mine.faqId };
    // Two suggestions made at once pick the same attempt, and only one stands.
    await expect(insert(collections.faqSuggestions, await suggestion(same))).rejects.toMatchObject({
      code: 11000,
    });
    // A decision doesn't free the number either.
    await root
      .collection(collections.faqSuggestions)
      .updateOne({ _id: mine._id }, { $set: { state: "rejected", ...(await decision()) } });
    await expect(insert(collections.faqSuggestions, await suggestion(same))).rejects.toMatchObject({
      code: 11000,
    });
    // The next attempt stands beside an outline still pending, as after a withdrawal or expiry.
    const waiting = await suggestion();
    await insert(collections.faqSuggestions, waiting);
    await insert(
      collections.faqSuggestions,
      await suggestion({ authUserId: waiting.authUserId, faqId: waiting.faqId, attempt: 1 }),
    );
    await insert(collections.faqSuggestions, await suggestion({ ...same, attempt: 1 }));
    // Another FAQ, or another person, counts from 0 on its own.
    await insert(collections.faqSuggestions, await suggestion({ authUserId: mine.authUserId }));
    await insert(collections.faqSuggestions, await suggestion({ faqId: mine.faqId }));
  });
});

const words = (overrides: Document = {}): Document => ({
  _id: uuid(),
  reason: "The leave policy changed in March.",
  wording: null,
  decisionNote: null,
  expiresAt: in90Days,
  ...overrides,
});

describe("faqSuggestionTexts", () => {
  it("takes a reason alone, and with wording and HR's note, up to their limits", async () => {
    await insert(collections.faqSuggestionTexts, words());
    await insert(
      collections.faqSuggestionTexts,
      words({
        reason: "r".repeat(suggestionLimits.reason),
        wording: "w".repeat(suggestionLimits.wording),
        decisionNote: "n".repeat(suggestionLimits.decisionNote),
      }),
    );
  });

  it("refuses an empty or overlong text, and a missing one", async () => {
    await refused(collections.faqSuggestionTexts, words({ reason: "" }));
    await refused(collections.faqSuggestionTexts, words({ reason: null }));
    await refused(
      collections.faqSuggestionTexts,
      words({ reason: "r".repeat(suggestionLimits.reason + 1) }),
    );
    await refused(collections.faqSuggestionTexts, words({ wording: "" }));
    await refused(
      collections.faqSuggestionTexts,
      words({ wording: "w".repeat(suggestionLimits.wording + 1) }),
    );
    await refused(
      collections.faqSuggestionTexts,
      words({ decisionNote: "n".repeat(suggestionLimits.decisionNote + 1) }),
    );
    await refused(collections.faqSuggestionTexts, without(words(), "wording"));
  });

  it("keeps the words no longer than 90 days from now, at the insert and when HR adds a note", async () => {
    const latest = new Date(Date.now() + 90 * 86_400_000);
    const kept = words({ expiresAt: latest });
    await insert(collections.faqSuggestionTexts, kept);
    await refused(
      collections.faqSuggestionTexts,
      words({ expiresAt: new Date(Date.now() + 365 * 86_400_000) }),
    );
    await refused(
      collections.faqSuggestionTexts,
      words({ expiresAt: new Date(latest.getTime() + 5 * 60_000) }),
    );
    const texts = root.collection(collections.faqSuggestionTexts);
    // HR's note, written later, passes: the expiry set at sending is still within the bound.
    await texts.updateOne(
      { _id: kept._id },
      { $set: { decisionNote: "Covered by the new policy." } },
    );
    expect(await texts.findOne({ _id: kept._id })).toMatchObject({
      decisionNote: "Covered by the new policy.",
    });
    // Moving the expiry out is refused like a late insert.
    await expect(
      texts.updateOne(
        { _id: kept._id },
        { $set: { expiresAt: new Date(Date.now() + 365 * 86_400_000) } },
      ),
    ).rejects.toMatchObject(validationFailed);
  });

  it("refuses an extra field and a missing expiry", async () => {
    await refused(collections.faqSuggestionTexts, words({ authUserId: uuid() }));
    await refused(collections.faqSuggestionTexts, without(words(), "expiresAt"));
  });
});

describe("faqSuggestionWithdrawals", () => {
  it("takes a withdrawal once per suggestion, and refuses anything else", async () => {
    const withdrawal = { _id: uuid(), authUserId: uuid(), at };
    await insert(collections.faqSuggestionWithdrawals, withdrawal);
    await expect(
      insert(collections.faqSuggestionWithdrawals, { ...withdrawal, at: in90Days }),
    ).rejects.toMatchObject({ code: 11000 });
    await refused(collections.faqSuggestionWithdrawals, { _id: uuid(), authUserId: uuid() });
    await refused(collections.faqSuggestionWithdrawals, {
      _id: uuid(),
      authUserId: uuid(),
      at,
      reason: "x",
    });
    await refused(collections.faqSuggestionWithdrawals, { _id: "x", authUserId: uuid(), at });
  });
});

describe("suggestionCounts", () => {
  it("takes a day's count, and refuses anything else", async () => {
    await insert(collections.suggestionCounts, { _id: hash(), count: 3, expiresAt: in90Days });
    await refused(collections.suggestionCounts, { _id: hash(), count: 0, expiresAt: in90Days });
    await refused(collections.suggestionCounts, { _id: uuid(), count: 1, expiresAt: in90Days });
    await refused(collections.suggestionCounts, { _id: hash(), count: 1 });
    await refused(collections.suggestionCounts, {
      _id: hash(),
      count: 1,
      expiresAt: in90Days,
      authUserId: uuid(),
    });
  });
});

const outboxEvent = (overrides: Document = {}): Document => ({
  suggestionRef: uuid(),
  suggesterId: uuid(),
  kind: "approved",
  at,
  ...overrides,
});

describe("suggestionEvents", () => {
  it("takes an approval and a rejection", async () => {
    await insert(collections.suggestionEvents, outboxEvent());
    await insert(collections.suggestionEvents, outboxEvent({ kind: "rejected" }));
  });

  it("refuses an extra field, so no reason or name rides along", async () => {
    await refused(collections.suggestionEvents, outboxEvent({ decisionNote: "x" }));
    await refused(collections.suggestionEvents, outboxEvent({ faqId: await oid() }));
  });

  it("refuses another kind, a missing suggester and a bad id", async () => {
    await refused(collections.suggestionEvents, outboxEvent({ kind: "withdrawn" }));
    await refused(collections.suggestionEvents, without(outboxEvent(), "suggesterId"));
    await refused(collections.suggestionEvents, outboxEvent({ suggestionRef: "x" }));
    await refused(collections.suggestionEvents, outboxEvent({ _id: uuid() }));
  });
});

const opening = async (overrides: Document = {}): Promise<Document> => ({
  _id: uuid(),
  at,
  viewer: { personId: await oid(), authUserId: uuid(), role: "hr" },
  subjectPersonId: await oid(),
  what: "request",
  ref: uuid(),
  requestId: "req-1",
  ...overrides,
});

describe("accessEvents", () => {
  it("takes an opening of a person, a request, a question group and a suggestion", async () => {
    const person = await oid();
    await insert(collections.accessEvents, await opening({ what: "person", ref: person }));
    await insert(collections.accessEvents, await opening());
    await insert(
      collections.accessEvents,
      await opening({ what: "question_group", subjectPersonId: null }),
    );
    await insert(collections.accessEvents, await opening({ what: "suggestion" }));
    await insert(
      collections.accessEvents,
      await opening({
        viewer: { personId: await oid(), authUserId: uuid(), role: "manager" },
      }),
    );
  });

  it("refuses an extra field, so no content rides along", async () => {
    await refused(collections.accessEvents, await opening({ answers: { a: "x" } }));
    await refused(
      collections.accessEvents,
      await opening({
        viewer: { personId: await oid(), authUserId: uuid(), role: "hr", name: "x" },
      }),
    );
  });

  it("refuses a subject or ref that doesn't fit what was opened", async () => {
    // A group belongs to nobody; everything else to someone.
    await refused(collections.accessEvents, await opening({ what: "question_group" }));
    await refused(collections.accessEvents, await opening({ subjectPersonId: null }));
    // A person is named by their record's id; the rest by a random id.
    await refused(collections.accessEvents, await opening({ what: "person" }));
    await refused(collections.accessEvents, await opening({ ref: await oid() }));
    await refused(collections.accessEvents, await opening({ what: "faq" }));
  });

  it("refuses wrong kinds of value and a missing request id", async () => {
    await refused(collections.accessEvents, await opening({ _id: await oid() }));
    await refused(
      collections.accessEvents,
      await opening({ viewer: { personId: await oid(), authUserId: uuid(), role: "root" } }),
    );
    await refused(collections.accessEvents, await opening({ requestId: "" }));
    await refused(collections.accessEvents, await opening({ requestId: "r".repeat(101) }));
    await refused(collections.accessEvents, without(await opening(), "requestId"));
  });
});

describe("the audit envelope", () => {
  const audit = async (type: string): Promise<Document> => ({
    at,
    actor: { kind: "person", personId: await oid(), authUserId: uuid(), role: "hr" },
    action: "faq.edit",
    target: { type, id: uuid() },
    before: { state: "pending" },
    after: { state: "approved" },
    requestId: "req-1",
  });

  it("names an FAQ suggestion as a target, as well as every earlier target", async () => {
    await insert(collections.auditEvents, await audit("faq_suggestion"));
    for (const type of [
      "person",
      "membership",
      "policy",
      "faq",
      "question_group",
      "request",
      "form",
    ]) {
      await insert(collections.auditEvents, await audit(type));
    }
    await refused(collections.auditEvents, await audit("suggestion"));
  });

  it("takes the suggestion and group actions under the shared action rule", async () => {
    const event = async (action: string, type: string) => ({ ...(await audit(type)), action });
    for (const action of [
      "suggestions.submitted",
      "suggestions.withdrawn",
      "suggestions.decided",
    ]) {
      await insert(collections.auditEvents, await event(action, "faq_suggestion"));
    }
    await insert(
      collections.auditEvents,
      await event("questions.group_answered", "question_group"),
    );
    // The rule allows no underscore before the first dot.
    await refused(
      collections.auditEvents,
      await event("faq_suggestions.decided", "faq_suggestion"),
    );
  });
});

async function indexes(name: string): Promise<unknown[][]> {
  const list = await root.collection(name).listIndexes().toArray();
  return list
    .filter((index) => index.name !== "_id_")
    .map((index) => [
      index.name,
      index.key,
      index.expireAfterSeconds ?? null,
      index.unique ?? null,
      index.partialFilterExpression ?? null,
    ]);
}

describe("the indexes", () => {
  it("keeps one outline per attempt, and serves HR's queue and the suggester's list", async () => {
    expect(await indexes(collections.faqSuggestions)).toEqual([
      [
        "authUserId_faqId_attempt_unique",
        { authUserId: 1, faqId: 1, attempt: 1 },
        null,
        true,
        null,
      ],
      ["state_expiresAt_id", { state: 1, expiresAt: 1, _id: 1 }, null, null, null],
      ["authUserId_newest", { authUserId: 1, createdAt: -1 }, null, null, null],
    ]);
  });

  it("removes a suggestion's words and the daily counts when they expire, and no outline", async () => {
    expect(await indexes(collections.faqSuggestionTexts)).toEqual([
      ["expiresAt_ttl", { expiresAt: 1 }, 0, null, null],
    ]);
    expect(await indexes(collections.suggestionCounts)).toEqual([
      ["expiresAt_ttl", { expiresAt: 1 }, 0, null, null],
    ]);
    expect(await indexes(collections.faqSuggestionWithdrawals)).toEqual([]);
  });

  it("finds suggestion events by time for the retention command, with no expiry of their own", async () => {
    expect(await indexes(collections.suggestionEvents)).toEqual([
      ["at", { at: 1 }, null, null, null],
    ]);
  });

  it("lists a person's openings and a viewer's, newest first, and never expires them", async () => {
    expect(await indexes(collections.accessEvents)).toEqual([
      ["subjectPersonId_newest", { subjectPersonId: 1, at: -1 }, null, null, null],
      ["viewerPersonId_newest", { "viewer.personId": 1, at: -1 }, null, null, null],
    ]);
  });
});

describe("running the migrations again", () => {
  it("changes nothing and refuses nothing it took before", async () => {
    await expect(applyMigrations(await db.as("admin"), migrations)).resolves.toEqual({
      applied: [],
    });
    await suggestionsAndAccessEventsMigration.up(await db.connectAdmin());
    expect(await indexes(collections.faqSuggestions)).toHaveLength(3);
    // The documents written above still pass the validators, which were set again.
    expect(await root.collection(collections.accessEvents).countDocuments()).toBeGreaterThan(4);
    await insert(collections.faqSuggestions, await suggestion());
    await refused(collections.faqSuggestions, await suggestion({ reason: "x" }));
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
