import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { notifierOutboxes } from "@/lib/data/internal/migrations/0027-notifications";
import { gapSeen, type Outbox } from "@/lib/data/internal/notifier/notifier";
import {
  clockMarginMs,
  outboxKeeping,
  runRetention,
  runRetentionCommand,
} from "@/lib/data/internal/retention";

import { useAppDatabase } from "./access/fixtures";
import { recording, type Call } from "./request-fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * The retention command's removal of outbox events, as the retention user. The period rule removes
 * only what the notifier has passed, and nothing without its place; past the ceiling an event goes
 * whatever the notifier's state, `removedUpTo` records it, and the notifier's gap check sees it.
 * Event times are years ahead of the real clock, so the question outbox's own TTL never runs here.
 */

let db: TestDatabase;
let root: Db;
let retention: Db;
let ObjectIdClass: new () => unknown;

const dayMs = 86_400_000;
const now = new Date("2031-06-01T12:00:00Z");
/** The server's clock as these runs see it: the made-up `now`, which the clock check compares. */
const serverTime = async () => now;
const daysAgo = (days: number) => new Date(now.getTime() - days * dayMs);
const account = "00000000-0000-4000-8000-0000000000a1";

/** One event of `outbox`, at `at`, in the shape its validator takes. */
function eventOf(outbox: Outbox, at: Date): Document {
  const _id = new ObjectIdClass();
  if (outbox === "requestEvents") {
    return { _id, requestRef: "00000000-0000-4000-8000-0000000000b1", kind: "submitted", at };
  }
  if (outbox === "questionEvents") {
    return { _id, kind: "group_answered", faqRef: new ObjectIdClass(), askers: [account], at };
  }
  return {
    _id,
    suggestionRef: "00000000-0000-4000-8000-0000000000c1",
    suggesterId: account,
    kind: "approved",
    at,
  };
}

async function addEvents(outbox: Outbox, days: number[]): Promise<void> {
  await root.collection(outbox).insertMany(days.map((n) => eventOf(outbox, daysAgo(n))));
}

/** The days ago of what is left in `outbox`, oldest first. */
async function left(outbox: Outbox): Promise<number[]> {
  const events = await root
    .collection<Document>(outbox)
    .find({}, { sort: { at: 1 }, projection: { at: 1 } })
    .toArray();
  return events.map((event) => Math.round((now.getTime() - (event.at as Date).getTime()) / dayMs));
}

/** Sets the notifier's place in `outbox`, as the notifier stores it. */
async function placeAt(outbox: Outbox, passedAt: Date | null, checkedAt: Date): Promise<void> {
  await root.collection(collections.notifierState).insertOne({
    _id: outbox,
    resumeToken: null,
    ...(passedAt ? { passedAt, startAt: passedAt } : { startAt: checkedAt }),
    checkedAt,
  } as Document);
}

const removedUpTo = async (outbox: Outbox) =>
  (await root.collection<Document>(collections.retentionState).findOne({ _id: outbox as never }))
    ?.removedUpTo as Date | undefined;

/** The notifier's own gap decision on what is stored now. */
async function gapShown(outbox: Outbox): Promise<boolean> {
  const stored = await root
    .collection<Document>(collections.notifierState)
    .findOne({ _id: outbox as never });
  return gapSeen(
    outbox,
    stored as unknown as { passedAt: Date; checkedAt?: Date },
    await removedUpTo(outbox),
    now,
  );
}

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  retention = await db.as("retention");
  ObjectIdClass = (await root.collection("idSource").insertOne({})).insertedId
    .constructor as new () => unknown;
}, 180_000);

beforeEach(async () => {
  for (const name of [...notifierOutboxes, collections.notifierState, collections.retentionState]) {
    await root.collection(name).deleteMany({});
  }
});

afterAll(async () => {
  await db?.drop();
});

describe("the keeping periods", () => {
  it("are the design's: 90 days and a year for requests and suggestions, 14 and 90 for questions", () => {
    expect(outboxKeeping).toEqual({
      requestEvents: { periodDays: 90, ceilingDays: 365 },
      questionEvents: { periodDays: 14, ceilingDays: 90 },
      suggestionEvents: { periodDays: 90, ceilingDays: 365 },
    });
  });
});

describe("outbox removal", () => {
  it("with the notifier's place a year old, removes only past the ceilings, records it, and shows the gap", async () => {
    for (const outbox of notifierOutboxes) {
      await placeAt(outbox, daysAgo(365), daysAgo(365));
      await addEvents(outbox, [400, 370, 300, 100, 80, 10]);
    }
    const report = await runRetention(retention, { apply: true, now, serverTime });

    // Request and suggestion events: those past the year go, those before it stay.
    expect(await left("requestEvents")).toEqual([300, 100, 80, 10]);
    expect(await left("suggestionEvents")).toEqual([300, 100, 80, 10]);
    // Question events older than 90 days go, though the notifier hasn't passed them.
    expect(await left("questionEvents")).toEqual([80, 10]);
    expect(report).toMatchObject({ eventsRemoved: 2 + 2 + 4, refusedPlaces: 0 });

    expect(await removedUpTo("requestEvents")).toEqual(daysAgo(370));
    expect(await removedUpTo("suggestionEvents")).toEqual(daysAgo(370));
    expect(await removedUpTo("questionEvents")).toEqual(daysAgo(100));
    // Removed events the notifier had not passed: the gap check shows the banner.
    expect(await gapShown("questionEvents")).toBe(true);
    // Everything removed from requests was before its place less a day.
    expect(await gapShown("requestEvents")).toBe(false);
  });

  it("records removedUpTo for the period rule and for the ceiling, and the gap check stays quiet when all were passed", async () => {
    // A fresh check-in, so the question outbox's own 90-day check-in rule doesn't speak.
    for (const outbox of notifierOutboxes) await placeAt(outbox, daysAgo(2), daysAgo(0));
    await addEvents("requestEvents", [120, 95, 60]);
    await addEvents("questionEvents", [95, 20, 13]);
    await runRetention(retention, { apply: true, now, serverTime });

    // Period rule: older than 90 days and passed; the 60-day one stays.
    expect(await left("requestEvents")).toEqual([60]);
    expect(await removedUpTo("requestEvents")).toEqual(daysAgo(95));
    // Ceiling (95 days) and period (20 days: past 14 and passed) alike; 13 days stays.
    expect(await left("questionEvents")).toEqual([13]);
    expect(await removedUpTo("questionEvents")).toEqual(daysAgo(20));
    expect(await removedUpTo("suggestionEvents")).toBeUndefined();
    for (const outbox of notifierOutboxes) expect(await gapShown(outbox), outbox).toBe(false);

    // removedUpTo only rises: a later run removing older events leaves it, a newer one raises it.
    await root
      .collection(collections.notifierState)
      .updateOne({ _id: "questionEvents" as never }, { $set: { passedAt: daysAgo(200) } });
    await addEvents("questionEvents", [92, 300]);
    await runRetention(retention, { apply: true, now, serverTime });
    expect(await removedUpTo("questionEvents")).toEqual(daysAgo(20));
    expect(await left("questionEvents")).toEqual([13]);
    await root
      .collection(collections.retentionState)
      .updateOne({ _id: "questionEvents" as never }, { $set: { removedUpTo: daysAgo(150) } });
    await addEvents("questionEvents", [91]);
    await runRetention(retention, { apply: true, now, serverTime });
    expect(await removedUpTo("questionEvents")).toEqual(daysAgo(91));
    expect(await gapShown("questionEvents")).toBe(true);
  });

  it("never removes an event the notifier hasn't passed under the period rule", async () => {
    // The place is 100 days back: all three events are past their 90 days, but only the one older
    // than the place less a day goes. The one just before the place is within the day an event's
    // time may precede its commit, so it may not have been passed yet.
    for (const outbox of notifierOutboxes) await placeAt(outbox, daysAgo(100), daysAgo(0));
    await addEvents("requestEvents", [102, 100.6, 99]);
    await runRetention(retention, { apply: true, now, serverTime });
    expect(await left("requestEvents")).toEqual([101, 99]);
    expect(await removedUpTo("requestEvents")).toEqual(daysAgo(102));
  });

  it("removes nothing under the period rule without a place, or with a place no replay finished", async () => {
    await placeAt("requestEvents", null, daysAgo(0));
    await addEvents("requestEvents", [300, 200]);
    await addEvents("suggestionEvents", [300, 400]);
    const report = await runRetention(retention, { apply: true, now, serverTime });
    expect(await left("requestEvents")).toEqual([300, 200]);
    // No state at all: the ceiling alone.
    expect(await left("suggestionEvents")).toEqual([300]);
    expect(report).toMatchObject({ eventsRemoved: 1, refusedPlaces: 0 });
  });

  it("refuses a place newer than the notifier's check-in: the ceiling alone, and a failed run", async () => {
    await placeAt("requestEvents", daysAgo(1), daysAgo(5));
    await addEvents("requestEvents", [400, 200]);
    const lines: string[] = [];
    const clean = await runRetentionCommand(retention.client, db.name, {
      apply: true,
      now,
      serverTime,
      print: (line) => lines.push(line),
    });
    expect(clean).toBe(false);
    expect(await left("requestEvents")).toEqual([200]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /removed 1 outbox events; .* 1 notifier places are newer than its check-in and were not believed\.$/,
    );
  });

  it("believes a place up to a minute newer than the check-in, for the two clocks, and no more", async () => {
    const checkedAt = daysAgo(5);
    const ahead = (ms: number) => new Date(checkedAt.getTime() + ms);
    await placeAt("requestEvents", ahead(clockMarginMs), checkedAt);
    expect((await runRetention(retention, { apply: false, now, serverTime })).refusedPlaces).toBe(
      0,
    );
    await root.collection(collections.notifierState).deleteOne({ _id: "requestEvents" as never });
    await placeAt("requestEvents", ahead(clockMarginMs + 1_000), checkedAt);
    expect((await runRetention(retention, { apply: false, now, serverTime })).refusedPlaces).toBe(
      1,
    );
  });

  it("counts what it would remove in a dry run, and writes nothing", async () => {
    for (const outbox of notifierOutboxes) await placeAt(outbox, daysAgo(365), daysAgo(365));
    await addEvents("questionEvents", [100, 80]);
    const calls: Call[] = [];
    const report = await runRetention(recording(retention, calls), {
      apply: false,
      now,
      serverTime,
    });
    expect(report.eventsRemoved).toBe(1);
    expect(calls).toEqual([]);
    expect(await left("questionEvents")).toEqual([100, 80]);
    expect(await removedUpTo("questionEvents")).toBeUndefined();
  });
});

describe("bounded writes", () => {
  it("removes a page of read ids at a time, each after raising removedUpTo, and writes nothing else", async () => {
    await addEvents(
      "requestEvents",
      Array.from({ length: 1_203 }, (_, i) => 400 + i / 100),
    );
    const calls: Call[] = [];
    const report = await runRetention(recording(retention, calls), {
      apply: true,
      now,
      serverTime,
    });
    expect(report.eventsRemoved).toBe(1_203);
    expect(await left("requestEvents")).toEqual([]);

    const outboxCalls = calls.filter(
      (call) =>
        call.collection === collections.retentionState ||
        notifierOutboxes.includes(call.collection as Outbox),
    );
    // Oldest first: three pages, each a mark then its removal.
    expect(outboxCalls.map(({ collection, method }) => [collection, method])).toEqual(
      Array.from({ length: 3 }, () => [
        [collections.retentionState, "updateOne"],
        [collections.requestEvents, "deleteMany"],
      ]).flat(),
    );
    const sizes: number[] = [];
    for (const call of outboxCalls) {
      if (call.method === "updateOne") {
        expect(call.args[0]).toEqual({ _id: "requestEvents" });
        const update = call.args[1] as Document;
        expect(Object.keys(update)).toEqual(["$max"]);
        expect(Object.keys(update.$max as Document)).toEqual(["removedUpTo"]);
        expect(call.args[2]).toEqual({ upsert: true });
        continue;
      }
      const filter = call.args[0] as Document;
      expect(Object.keys(filter)).toEqual(["_id"]);
      expect(Object.keys(filter._id as Document)).toEqual(["$in"]);
      expect(call.args).toHaveLength(1);
      sizes.push(((filter._id as Document).$in as unknown[]).length);
    }
    expect(sizes).toEqual([500, 500, 203]);
    // The other writes are the request side's, which retention.test.ts holds.
    for (const call of calls.filter((one) => !outboxCalls.includes(one))) {
      expect([
        collections.requestAnswers,
        collections.requestNotes,
        collections.requestDrafts,
      ]).toContain(call.collection);
    }
    expect(await removedUpTo("requestEvents")).toEqual(daysAgo(400));
  });
});

describe("what the retention login reads of the outboxes", () => {
  it("names the fields of each outbox and place read, so it never reads who was told", () => {
    const source = readFileSync(join(process.cwd(), "src/lib/data/internal/retention.ts"), "utf8");
    // The outboxes are reached only through the one outbox handle, and the places only once.
    expect(
      source.match(/collections\.(requestEvents|questionEvents|suggestionEvents)\b/g),
    ).toBeNull();
    expect(source.match(/collections\[outbox\]/g)).toHaveLength(1);
    expect(source.match(/collections\.notifierState/g)).toHaveLength(1);
    expect(source).toMatch(/const events = db\.collection\(collections\[outbox\]\);/);
    // On the outbox: a count, a page of ids and times, and a removal of the ids read.
    const uses = [...source.matchAll(/\bevents\s*\.(\w+)\(/g)].map(([, method]) => method);
    expect(uses.sort()).toEqual(["countDocuments", "deleteMany", "find"]);
    const page = source.slice(source.search(/\bevents\s*\.find\(/));
    expect(page.slice(0, page.indexOf("})"))).toMatch(/projection: \{ _id: 1, at: 1 \},/);
    // The places: the ids and the two times the cutoff needs.
    const places = source.slice(source.indexOf("collections.notifierState"));
    expect(places.slice(0, places.indexOf("})"))).toMatch(
      /projection: \{ _id: 1, passedAt: 1, checkedAt: 1 \},/,
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
