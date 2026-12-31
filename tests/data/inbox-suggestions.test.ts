import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { inboxCount, inboxCountCap, queueCountCap, queueCounts } from "@/lib/data/access/inbox";
import { ReadRefused } from "@/lib/data/access/people";
import { waitingQueueLimit, waitingSuggestions } from "@/lib/data/access/suggestions";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";

import {
  addMember,
  addOrg,
  capsFor,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./access/fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/** What getDatabase returns: the real database, or, while `stub` is set, what it builds. */
const database = vi.hoisted(() => ({
  stub: undefined as ((real: unknown) => unknown) | undefined,
}));
vi.mock("@/lib/data/internal/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/data/internal/client")>();
  return {
    ...real,
    getDatabase: () => (database.stub ? database.stub(real.getDatabase()) : real.getDatabase()),
  };
});

/*
 * HR's queue of waiting suggestions, the inbox count it feeds, and the capped queue counts: HR
 * only, oldest first, withdrawn ones dropped in bounded batches, never who suggested or any words.
 */

const dayMs = 86_400_000;
let db: TestDatabase;
let root: Db;
let hrCaps: Capabilities;
let employeeCaps: Capabilities;
let managerCaps: Capabilities;
let org: Org;
/** An ObjectId, made by the driver for the test, which may not import it. */
type ObjectId = ReturnType<Org["newId"]>;
let faqId: ObjectId;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  org = await addOrg(root);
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
  await Promise.all(
    [
      collections.faqSuggestions,
      collections.faqSuggestionWithdrawals,
      collections.questionGroups,
      collections.faqs,
    ].map((name) => root.collection(name).deleteMany({})),
  );
  faqId = await addFaq("How many days of leave?");
});

const collection = (name: string) => root.collection<Document>(name);

async function addFaq(question: string, status = "active"): Promise<ObjectId> {
  const id = org.newId();
  await collection(collections.faqs).insertOne(
    { _id: id as never, question, status },
    { bypassDocumentValidation: true },
  );
  return id;
}

let clock = Date.now() - 30 * dayMs;

/**
 * Adds `count` outlines, each a second newer than the last unless `sameTime` keeps one expiresAt,
 * and returns their ids, oldest first.
 */
async function addOutlines(
  count: number,
  options: {
    state?: "pending" | "rejected";
    withdrawn?: boolean;
    expired?: boolean;
    sameTime?: boolean;
    faq?: ObjectId;
  } = {},
): Promise<string[]> {
  if (count === 0) return [];
  const shared = (clock += 1_000);
  const outlines = Array.from({ length: count }, () => {
    const createdAt = new Date(
      options.expired ? Date.now() - 91 * dayMs : options.sameTime ? shared : (clock += 1_000),
    );
    return {
      _id: randomUUID(),
      faqId: options.faq ?? faqId,
      faqVersionNumber: 1,
      authUserId: randomUUID(),
      personId: org.newId(),
      attempt: 0,
      state: options.state ?? "pending",
      createdAt,
      expiresAt: new Date(createdAt.getTime() + 90 * dayMs),
      ...(options.state === "rejected"
        ? {
            decidedAt: new Date(),
            decidedBy: { personId: org.newId(), authUserId: randomUUID() },
          }
        : {}),
    };
  });
  // Ids sorted, so with one expiresAt the order is the read's.
  if (options.sameTime) outlines.sort((a, b) => (a._id < b._id ? -1 : 1));
  await collection(collections.faqSuggestions).insertMany(outlines as Document[]);
  if (options.withdrawn) {
    await collection(collections.faqSuggestionWithdrawals).insertMany(
      outlines.map((outline) => ({
        _id: outline._id,
        authUserId: outline.authUserId,
        at: new Date(),
      })) as Document[],
    );
  }
  return outlines.map((outline) => outline._id);
}

async function addGroups(count: number, state: "open" | "resolved" = "open") {
  if (count === 0) return;
  const now = new Date();
  await collection(collections.questionGroups).insertMany(
    Array.from({ length: count }, (_, index) => ({
      _id: randomUUID(),
      state,
      count: 1,
      representativeId: randomUUID(),
      createdOn: now,
      updatedOn: new Date(now.getTime() - index * 1_000),
      ...(state === "resolved" ? { resolvedAt: now, resolvedBy: randomUUID() } : {}),
    })) as Document[],
  );
}

const ids = (result: { items: { id: string }[] }) => result.items.map((item) => item.id);

describe("HR's suggestion queue", () => {
  it("is HR's alone", async () => {
    await addOutlines(1);
    await expect(waitingSuggestions(employeeCaps)).rejects.toBeInstanceOf(ReadRefused);
    await expect(waitingSuggestions(managerCaps)).rejects.toBeInstanceOf(ReadRefused);
    await expect(waitingSuggestions({ ...hrCaps } as never)).rejects.toThrow(TypeError);
    await expect(waitingSuggestions(hrCaps, { stopAt: 52 })).rejects.toThrow(RangeError);
    await expect(waitingSuggestions(hrCaps, { stopAt: 1 })).rejects.toThrow(RangeError);
  });

  it("lists waiting ones oldest first, with the FAQ's question and nothing about the sender", async () => {
    const gone = org.newId();
    const [first, second] = await addOutlines(2);
    const [third] = await addOutlines(1, { faq: gone });
    const result = await waitingSuggestions(hrCaps);
    expect(result).toEqual({
      items: [
        {
          id: first,
          faqId: String(faqId),
          question: "How many days of leave?",
          createdAt: expect.any(Date),
        },
        {
          id: second,
          faqId: String(faqId),
          question: "How many days of leave?",
          createdAt: expect.any(Date),
        },
        // The FAQ is gone: the suggestion still waits, with no question to show.
        { id: third, faqId: String(gone), question: null, createdAt: expect.any(Date) },
      ],
      more: false,
      cutShort: false,
    });
  });

  it("names a merged FAQ by the one it was merged into, keeping the suggestion's own FAQ id", async () => {
    const survivor = await addFaq("How much leave do I get?");
    const old = org.newId();
    await collection(collections.faqs).insertOne(
      {
        _id: old as never,
        question: "Old leave question?",
        status: "merged",
        mergedInto: survivor,
      },
      { bypassDocumentValidation: true },
    );
    const [id] = await addOutlines(1, { faq: old });
    expect((await waitingSuggestions(hrCaps)).items).toEqual([
      { id, faqId: String(old), question: "How much leave do I get?", createdAt: expect.any(Date) },
    ]);
    // Counted only, the questions are left out.
    expect((await waitingSuggestions(hrCaps, { questions: false })).items[0]!.question).toBeNull();
  });

  it("leaves out withdrawn, decided and expired ones", async () => {
    await addOutlines(3, { withdrawn: true });
    await addOutlines(2, { state: "rejected" });
    await addOutlines(2, { expired: true });
    const waiting = await addOutlines(2);
    expect(ids(await waitingSuggestions(hrCaps))).toEqual(waiting);
  });

  it("finds a waiting one behind more withdrawn ones than a batch holds", async () => {
    await addOutlines(120, { withdrawn: true });
    const [waiting] = await addOutlines(1);
    expect(await waitingSuggestions(hrCaps)).toMatchObject({ more: false, cutShort: false });
    expect(ids(await waitingSuggestions(hrCaps))).toEqual([waiting]);
  });

  it("shows the limit and says there are more, past it", async () => {
    expect(waitingQueueLimit).toBe(50);
    const waiting = await addOutlines(51);
    const result = await waitingSuggestions(hrCaps);
    expect(ids(result)).toEqual(waiting.slice(0, 50));
    expect(result).toMatchObject({ more: true, cutShort: false });
  });

  it("says older ones may follow, never an exact count, behind 600 withdrawn ones", async () => {
    await addOutlines(600, { withdrawn: true });
    await addOutlines(1);
    expect(await waitingSuggestions(hrCaps)).toEqual({ items: [], more: false, cutShort: true });
    expect(await inboxCount(hrCaps)).toEqual({ count: 0, more: true });
  });

  it("shows each of several sharing one expiresAt across a batch's edge once", async () => {
    // 50 withdrawn and three waiting, all at one time: the first batch ends on the first waiting
    // one, and the next resumes after its id, not its time.
    const all = await addOutlines(53, { sameTime: true });
    await collection(collections.faqSuggestionWithdrawals).insertMany(
      all
        .slice(0, 50)
        .map((id) => ({ _id: id, authUserId: randomUUID(), at: new Date() })) as Document[],
    );
    expect(ids(await waitingSuggestions(hrCaps))).toEqual(all.slice(50));
  });

  it("reads each batch through the queue index, examining no more than a batch holds", async () => {
    await addOutlines(130, { withdrawn: true });
    await addOutlines(3);
    await addOutlines(40, { state: "rejected" });
    const sent: { filter: Document; options: Document }[] = [];
    database.stub = (real) => ({
      collection(name: string) {
        const found = (real as Db).collection(name);
        if (name !== collections.faqSuggestions) return found;
        return {
          find(filter: Document, options: Document) {
            sent.push({ filter, options });
            return found.find(filter, options);
          },
        };
      },
    });
    try {
      expect((await waitingSuggestions(hrCaps)).items).toHaveLength(3);
    } finally {
      database.stub = undefined;
    }

    expect(sent).toHaveLength(3);
    for (const { filter, options } of sent) {
      expect(options.projection).toEqual({ faqId: 1, createdAt: 1, expiresAt: 1 });
      expect(options.maxTimeMS).toBeGreaterThan(0);
      // The explain runs without the time limit, so a slow machine can't fail it.
      const rest = Object.fromEntries(
        Object.entries(options).filter(([key]) => key !== "maxTimeMS"),
      );
      const plan = await collection(collections.faqSuggestions)
        .find(filter, rest as never)
        .explain("executionStats");
      expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain("state_expiresAt_id");
      expect(
        plan.executionStats.totalDocsExamined,
        JSON.stringify(plan.queryPlanner.winningPlan),
      ).toBeLessThanOrEqual(51);
    }
  });
});

describe("the inbox count", () => {
  it("adds waiting suggestions to open groups, up to the cap", async () => {
    expect(inboxCountCap).toBe(10);
    await addGroups(3);
    await addOutlines(4);
    await addOutlines(5, { withdrawn: true });
    expect(await inboxCount(hrCaps)).toEqual({ count: 7, more: false });
    await addOutlines(3);
    expect(await inboxCount(hrCaps)).toEqual({ count: 10, more: false });
    await addOutlines(1);
    expect(await inboxCount(hrCaps)).toEqual({ count: 10, more: true });
  });

  it("says more when either part alone is past the cap", async () => {
    await addOutlines(11);
    expect(await inboxCount(hrCaps)).toEqual({ count: 10, more: true });
    await collection(collections.faqSuggestions).deleteMany({});
    await addGroups(11);
    expect(await inboxCount(hrCaps)).toEqual({ count: 10, more: true });
  });

  it("is HR's alone", async () => {
    await expect(inboxCount(employeeCaps)).rejects.toBeInstanceOf(ReadRefused);
    await expect(inboxCount(managerCaps)).rejects.toBeInstanceOf(ReadRefused);
  });
});

describe("the queue counts", () => {
  it("counts open groups and FAQs to review up to the cap, and says when there are more", async () => {
    expect(queueCountCap).toBe(50);
    await addGroups(50);
    await addGroups(20, "resolved");
    for (let index = 0; index < 3; index += 1) await addFaq(`Stale ${index}?`, "needs_review");
    expect(await queueCounts(hrCaps)).toEqual({
      openGroups: { count: 50, more: false },
      faqsToReview: { count: 3, more: false },
    });
    await addGroups(1);
    expect((await queueCounts(hrCaps)).openGroups).toEqual({ count: 50, more: true });
  });

  it("is HR's alone", async () => {
    await expect(queueCounts(employeeCaps)).rejects.toBeInstanceOf(ReadRefused);
    await expect(queueCounts(managerCaps)).rejects.toBeInstanceOf(ReadRefused);
    await expect(queueCounts({ ...hrCaps } as never)).rejects.toThrow(TypeError);
  });

  it("examines no more than the cap and one, through each queue's index", async () => {
    await addGroups(200);
    for (let index = 0; index < 60; index += 1) await addFaq(`Stale ${index}?`, "needs_review");
    const sent: { name: string; pipeline: Document[]; options: Document }[] = [];
    database.stub = (real) => ({
      collection(name: string) {
        const found = (real as Db).collection(name);
        return {
          aggregate(pipeline: Document[], options: Document) {
            sent.push({ name, pipeline, options });
            return found.aggregate(pipeline, options);
          },
        };
      },
    });
    try {
      expect(await queueCounts(hrCaps)).toEqual({
        openGroups: { count: 50, more: true },
        faqsToReview: { count: 50, more: true },
      });
    } finally {
      database.stub = undefined;
    }

    expect(sent.map(({ name, options }) => [name, options.hint])).toEqual([
      [collections.questionGroups, "state_updatedOn"],
      [collections.faqs, "status_audiences"],
    ]);
    for (const { name, pipeline, options } of sent) {
      expect(options.maxTimeMS).toBeGreaterThan(0);
      const plan = (await root
        .collection(name)
        .aggregate(pipeline, { hint: options.hint })
        .explain("executionStats")) as Document;
      const stats = JSON.stringify(plan);
      // A count over a covered index reads keys alone, so both are bounded: documents to the cap
      // and one, keys to that and one more, as the scan stops after the limit.
      const examined = (field: string) =>
        [...stats.matchAll(new RegExp(`"${field}":(\\d+)`, "g"))].map((match) => Number(match[1]));
      expect(examined("totalKeysExamined").length).toBeGreaterThan(0);
      for (const count of examined("totalDocsExamined")) {
        expect(count).toBeLessThanOrEqual(queueCountCap + 1);
      }
      for (const count of examined("totalKeysExamined")) {
        expect(count).toBeLessThanOrEqual(queueCountCap + 2);
      }
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
