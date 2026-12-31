import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { deadLetterCap, delayedAfterMs, gapShownMs, noticesHealth } from "@/lib/data/access/inbox";
import { ReadRefused } from "@/lib/data/access/people";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";

import { addMember, addOrg, capsFor, sessionFor, useAppDatabase } from "./access/fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * The state of notices HR's inbox warns about, from the notifier's own records: delayed when its
 * check-in is old or missing, a gap it saw shown for seven days, and dead letters not yet redriven
 * counted up to a cap. The clock is passed in, so each edge is tested exactly.
 */

const minuteMs = 60_000;
const dayMs = 86_400_000;
let db: TestDatabase;
let root: Db;
let hrCaps: Capabilities;
let employeeCaps: Capabilities;
let managerCaps: Capabilities;
const now = new Date("2026-12-31T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const org = await addOrg(root);
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  const employee = await addMember(root, org);
  const manager = await addMember(root, org, { role: "manager" });
  [hrCaps, employeeCaps, managerCaps] = await Promise.all(
    [hr, employee, manager].map((member) => capsFor(sessionFor(member.authUserId))),
  );
});

afterAll(async () => {
  await db?.drop();
});

beforeEach(async () => {
  await state().deleteMany({});
});

const state = () => root.collection<Document>(collections.notifierState);
const health = () => noticesHealth(hrCaps, { now });

async function checkIn(at: Date) {
  await state().updateOne(
    { _id: "heartbeat" as never },
    { $set: { checkedAt: at } },
    { upsert: true },
  );
}

async function place(outbox: string, fields: Document = {}) {
  await state().insertOne({
    _id: outbox as never,
    resumeToken: null,
    checkedAt: ago(minuteMs),
    ...fields,
  });
}

let sequence = 0;
async function deadLetters(count: number, redriven = false) {
  if (count === 0) return;
  await state().insertMany(
    Array.from({ length: count }, () => ({
      _id: `dead:requestEvents:${(++sequence).toString(16).padStart(24, "0")}:event`,
      outbox: "requestEvents",
      error: "refused",
      at: ago(dayMs),
      expiresAt: new Date(now.getTime() + 89 * dayMs),
      ...(redriven ? { redrivenAt: ago(minuteMs) } : {}),
    })) as Document[],
  );
}

describe("the state of notices", () => {
  it("is HR's alone", async () => {
    await expect(noticesHealth(employeeCaps)).rejects.toBeInstanceOf(ReadRefused);
    await expect(noticesHealth(managerCaps)).rejects.toBeInstanceOf(ReadRefused);
    await expect(noticesHealth({ ...hrCaps } as never)).rejects.toThrow(TypeError);
  });

  it("says notices are delayed with no check-in, or one over five minutes old", async () => {
    expect(delayedAfterMs).toBe(5 * minuteMs);
    expect((await health()).delayed).toBe(true);
    await checkIn(ago(4 * minuteMs));
    expect((await health()).delayed).toBe(false);
    await checkIn(ago(5 * minuteMs));
    expect((await health()).delayed).toBe(false);
    await checkIn(ago(5 * minuteMs + 1_000));
    expect((await health()).delayed).toBe(true);
  });

  it("shows a gap the notifier saw for seven days, and not after", async () => {
    expect(gapShownMs).toBe(7 * dayMs);
    await checkIn(now);
    await place("requestEvents");
    await place("questionEvents", { gapSeenAt: ago(7 * dayMs + minuteMs) });
    expect((await health()).gapSeen).toBe(false);
    await state().updateOne(
      { _id: "suggestionEvents" as never },
      { $set: { resumeToken: null, checkedAt: now, gapSeenAt: ago(7 * dayMs - minuteMs) } },
      { upsert: true },
    );
    expect(await health()).toEqual({
      delayed: false,
      gapSeen: true,
      deadLetters: { count: 0, more: false },
    });
  });

  it("counts dead letters not yet redriven, up to the cap", async () => {
    expect(deadLetterCap).toBe(50);
    await deadLetters(30, true);
    expect((await health()).deadLetters).toEqual({ count: 0, more: false });
    await deadLetters(50);
    expect((await health()).deadLetters).toEqual({ count: 50, more: false });
    await deadLetters(1);
    expect((await health()).deadLetters).toEqual({ count: 50, more: true });
  });

  it("reads the time of day from the clock when none is passed", async () => {
    await checkIn(new Date());
    expect((await noticesHealth(hrCaps)).delayed).toBe(false);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
