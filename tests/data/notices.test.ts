import { randomBytes } from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from "vitest";

import {
  markAllNoticesRead,
  markNoticeRead,
  myNotifications,
  noticeListLimit,
  unreadCount,
  unreadWindow,
} from "@/lib/data/access/notifications";
import { getDatabase } from "@/lib/data/internal/client";
import { collections } from "@/lib/data/internal/collections";
import { createMongoClient, type Db, type Document } from "@/lib/data/internal/connection";
import { notificationsMigration } from "@/lib/data/internal/migrations/0027-notifications";
import { DataUnavailable, type Capabilities } from "@/lib/data/internal/policy";
import {
  createNotificationService,
  markAllLimit,
  noticesUser,
  readMarkId,
} from "@/lib/data/internal/privileged/notification-service";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import { userNames } from "@/lib/data/internal/setup";

import { addMember, addOrg, capsFor, sessionFor, useAppDatabase } from "./access/fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/**
 * What getDatabase returns: the real database, or, while `stub` is set, what it builds. A stub
 * that records the queries lets the plan tests explain the reads exactly as the module sends them.
 */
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
 * A member's notices on the data side: each reads and marks only their own, a read mark counts
 * only for its own recipient, the unread count looks at the latest notices only, the reads use
 * their indexes, and a failed read is DataUnavailable, which hides the bell rather than the page.
 */

const day = 86_400_000;
let db: TestDatabase;
let root: Db;
let org: Awaited<ReturnType<typeof addOrg>>;
let employee: { authUserId: string };
let colleague: { authUserId: string };
let hr: { authUserId: string };
let employeeCaps: Capabilities;
let colleagueCaps: Capabilities;
let hrCaps: Capabilities;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const password = randomBytes(18).toString("base64url");
  await root.command({ updateUser: userNames.notices, pwd: password });
  const server = new URL(inject("mongoRootUrl"));
  process.env.MONGODB_NOTICES_URL = `mongodb://${userNames.notices}:${password}@${server.host}/?directConnection=true&authSource=${db.name}`;
  org = await addOrg(root);
  employee = await addMember(root, org);
  colleague = await addMember(root, org);
  hr = await addMember(root, org, { role: "hr", permissions: [] });
  employeeCaps = await capsFor(sessionFor(employee.authUserId));
  colleagueCaps = await capsFor(sessionFor(colleague.authUserId));
  hrCaps = await capsFor(sessionFor(hr.authUserId));
});

afterAll(async () => {
  await getDatabase().client.close();
  await db.drop();
});

afterEach(() => {
  database.stub = undefined;
});

let sequence = 0;
const next = () => (++sequence).toString(16);
const hash = () => next().padStart(64, "c");
const uuid = () => `00000000-0000-4000-8000-${next().padStart(12, "0")}`;

/** A notice for `recipientId`, made `ageMs` ago, expiring 90 days after that. */
async function addNotice(
  recipientId: string,
  { ageMs = 0, expiresInMs = 90 * day }: { ageMs?: number; expiresInMs?: number } = {},
): Promise<string> {
  const createdAt = new Date(Date.now() - ageMs);
  const notice = {
    _id: hash(),
    recipientId,
    kind: "request.approved",
    ref: { type: "request", id: uuid() },
    createdAt,
    expiresAt: new Date(createdAt.getTime() + expiresInMs),
  };
  await root.collection<Document>(collections.notifications).insertOne(notice as Document);
  return notice._id;
}

const marksOf = (recipientId: string) =>
  root.collection<Document>(collections.notificationReads).find({ recipientId }).toArray();

describe("the notification service's login", () => {
  it("is the notices user setup makes, and the service refuses any other", async () => {
    expect(noticesUser).toBe(userNames.notices);
    // The application's own client, as hr-app.
    const app = getDatabase().client;
    expect(() => createNotificationService({ client: app, database: db.name })).toThrow(
      /notices user/,
    );
    const notices = createMongoClient(process.env.MONGODB_NOTICES_URL!);
    try {
      expect(() => createNotificationService({ client: notices, database: "another" })).toThrow(
        /notices user/,
      );
      expect(() => createNotificationService({ client: notices, database: db.name })).not.toThrow();
    } finally {
      await notices.close();
    }
  });
});

describe("myNotifications", () => {
  it("lists the viewer's own unexpired notices, newest first, with whether each is read", async () => {
    const owner = await addMember(root, org);
    const caps = await capsFor(sessionFor(owner.authUserId));
    const older = await addNotice(owner.authUserId, { ageMs: 2_000 });
    const newer = await addNotice(owner.authUserId, { ageMs: 1_000 });
    await addNotice(owner.authUserId, { ageMs: 91 * day });
    await addNotice(colleague.authUserId);
    await markNoticeRead(caps, older);

    const list = await myNotifications(caps);
    expect(list.map((notice) => [notice.id, notice.read])).toEqual([
      [newer, false],
      [older, true],
    ]);
    expect(Object.keys(list[0]!).sort()).toEqual(["createdAt", "id", "kind", "read", "ref"]);
    expect(list[0]!.ref).toMatchObject({ type: "request" });
  });

  it("shows at most the latest 50", async () => {
    const owner = await addMember(root, org);
    for (let index = 0; index < noticeListLimit + 5; index++) {
      await addNotice(owner.authUserId, { ageMs: (noticeListLimit + 5 - index) * 1_000 });
    }
    const list = await myNotifications(await capsFor(sessionFor(owner.authUserId)));
    expect(list).toHaveLength(noticeListLimit);
  });

  it("reads HR members' notices as their own, like anyone's, and no one else's", async () => {
    const mine = await addNotice(hr.authUserId);
    const theirs = await addNotice(employee.authUserId);
    const ids = (await myNotifications(hrCaps)).map((notice) => notice.id);
    expect(ids).toContain(mine);
    expect(ids).not.toContain(theirs);
  });
});

describe("marking a notice read", () => {
  it("marks the viewer's own notice once and returns what it points to", async () => {
    const id = await addNotice(employee.authUserId);
    const target = await markNoticeRead(employeeCaps, id);
    expect(target).toMatchObject({ kind: "request.approved", ref: { type: "request" } });
    expect(Object.keys(target!).sort()).toEqual(["kind", "ref"]);
    await expect(markNoticeRead(employeeCaps, id)).resolves.toEqual(target);
    const marks = (await marksOf(employee.authUserId)).filter((mark) => mark.notificationId === id);
    expect(marks).toHaveLength(1);
    const notice = await root
      .collection<Document>(collections.notifications)
      .findOne({ _id: id as never });
    expect(marks[0]).toMatchObject({
      _id: readMarkId(id, employee.authUserId),
      expiresAt: notice!.expiresAt,
    });
  });

  it("answers someone else's notice as a missing one, and writes nothing", async () => {
    const theirs = await addNotice(colleague.authUserId);
    const before = await root.collection(collections.notificationReads).countDocuments();
    await expect(markNoticeRead(employeeCaps, theirs)).resolves.toBeNull();
    await expect(markNoticeRead(employeeCaps, hash())).resolves.toBeNull();
    await expect(markNoticeRead(employeeCaps, "../notices")).resolves.toBeNull();
    await expect(markNoticeRead(employeeCaps, { $ne: null })).resolves.toBeNull();
    expect(await root.collection(collections.notificationReads).countDocuments()).toBe(before);
    expect((await myNotifications(colleagueCaps)).find((n) => n.id === theirs)?.read).toBe(false);
  });

  it("refuses an expired notice the TTL hasn't removed yet", async () => {
    const id = await addNotice(employee.authUserId, { ageMs: 2 * day, expiresInMs: day });
    await expect(markNoticeRead(employeeCaps, id)).resolves.toBeNull();
  });

  it("doesn't count a mark made for another recipient", async () => {
    const owner = await addMember(root, org);
    const caps = await capsFor(sessionFor(owner.authUserId));
    const id = await addNotice(owner.authUserId);
    // A mark planted with the notice's id but someone else as its reader.
    await root.collection<Document>(collections.notificationReads).insertOne({
      _id: readMarkId(id, colleague.authUserId) as never,
      notificationId: id,
      recipientId: colleague.authUserId,
      readAt: new Date(),
      expiresAt: new Date(Date.now() + day),
    });
    expect((await myNotifications(caps))[0]).toMatchObject({ id, read: false });
    expect(await unreadCount(caps)).toEqual({ unread: 1 });
    await markNoticeRead(caps, id);
    expect((await myNotifications(caps))[0]).toMatchObject({ id, read: true });
  });
});

describe("the unread count and marking all read", () => {
  it("counts unread among the latest 100 only", async () => {
    const owner = await addMember(root, org);
    const caps = await capsFor(sessionFor(owner.authUserId));
    const ids: string[] = [];
    for (let index = 0; index < unreadWindow + 10; index++) {
      ids.push(await addNotice(owner.authUserId, { ageMs: (unreadWindow + 10 - index) * 1_000 }));
    }
    expect(await unreadCount(caps)).toEqual({ unread: unreadWindow });
    // The newest two read; an old one past the window read too, which changes nothing.
    await markNoticeRead(caps, ids.at(-1)!);
    await markNoticeRead(caps, ids.at(-2)!);
    await markNoticeRead(caps, ids[0]!);
    expect(await unreadCount(caps)).toEqual({ unread: unreadWindow - 2 });
  });

  it("marks the latest 100, counts only new marks, and leaves others' notices alone", async () => {
    const owner = await addMember(root, org);
    const caps = await capsFor(sessionFor(owner.authUserId));
    const ids: string[] = [];
    for (let index = 0; index < markAllLimit + 3; index++) {
      ids.push(await addNotice(owner.authUserId, { ageMs: (markAllLimit + 3 - index) * 1_000 }));
    }
    await markNoticeRead(caps, ids.at(-1)!);
    const theirs = await addNotice(colleague.authUserId);

    expect(await markAllNoticesRead(caps)).toEqual({ marked: markAllLimit - 1 });
    expect(await unreadCount(caps)).toEqual({ unread: 0 });
    expect(await marksOf(owner.authUserId)).toHaveLength(markAllLimit);
    // The three oldest stay unmarked.
    const marked = new Set((await marksOf(owner.authUserId)).map((mark) => mark.notificationId));
    expect(ids.slice(0, 3).some((id) => marked.has(id))).toBe(false);
    expect((await myNotifications(colleagueCaps)).find((n) => n.id === theirs)?.read).toBe(false);

    expect(await markAllNoticesRead(caps)).toEqual({ marked: 0 });
    const nobody = await addMember(root, org);
    expect(await markAllNoticesRead(await capsFor(sessionFor(nobody.authUserId)))).toEqual({
      marked: 0,
    });
  });
});

describe("the reads' plans", () => {
  /** Every value of `key` anywhere in the explain output. */
  const valuesOf = (plan: unknown, key: string): unknown[] => {
    if (Array.isArray(plan)) return plan.flatMap((item) => valuesOf(item, key));
    if (plan === null || typeof plan !== "object") return [];
    return Object.entries(plan).flatMap(([name, value]) =>
      name === key ? [value] : valuesOf(value, key),
    );
  };

  /** The plan the server chose, without the ones it rejected. */
  const winning = (plan: Document) => JSON.stringify(plan.queryPlanner.winningPlan);

  type Sent = { name: string; filter: Document; options: Document };

  /** Runs `read` with getDatabase recording every find it sends. */
  async function recorded(read: () => Promise<unknown>): Promise<Sent[]> {
    const sent: Sent[] = [];
    database.stub = (real) => ({
      collection(name: string) {
        const collection = (real as Db).collection(name);
        return {
          find(filter: Document, options: Document) {
            sent.push({ name, filter, options });
            return collection.find(filter, options);
          },
        };
      },
    });
    await read();
    database.stub = undefined;
    return sent;
  }

  async function explained({ name, filter, options }: Sent) {
    // The explain runs without the time limit, so a slow machine can't fail it.
    const rest = Object.fromEntries(Object.entries(options).filter(([key]) => key !== "maxTimeMS"));
    return root
      .collection(name)
      .find(filter, rest as never)
      .explain("executionStats");
  }

  it("lists and counts through the recipient's indexes, with a time limit on every read", async () => {
    const owner = await addMember(root, org);
    const caps = await capsFor(sessionFor(owner.authUserId));
    // Plenty of other people's notices and marks, so a scan would show.
    for (let index = 0; index < 300; index++) {
      const id = await addNotice(index % 2 ? colleague.authUserId : employee.authUserId);
      if (index % 3 === 0) await markNoticeRead(index % 2 ? colleagueCaps : employeeCaps, id);
    }
    for (let index = 0; index < 120; index++) {
      const id = await addNotice(owner.authUserId, { ageMs: index * 1_000 });
      if (index % 2 === 0) await markNoticeRead(caps, id);
    }

    for (const [read, limit] of [
      [() => myNotifications(caps), noticeListLimit],
      [() => unreadCount(caps), unreadWindow],
    ] as const) {
      const sent = await recorded(read);
      expect(sent.map((query) => query.name)).toEqual([
        collections.notifications,
        collections.notificationReads,
      ]);
      for (const query of sent) expect(query.options.maxTimeMS).toBeGreaterThan(0);

      const listPlan = await explained(sent[0]!);
      const list = winning(listPlan);
      expect(list).toContain('"indexName":"recipientId_newest"');
      expect(list).not.toContain("COLLSCAN");
      expect(list).not.toContain('"stage":"SORT"');
      expect(Math.max(...valuesOf(listPlan, "totalDocsExamined").map(Number))).toBeLessThanOrEqual(
        limit,
      );

      const marks = await explained(sent[1]!);
      expect(winning(marks)).toContain('"indexName":"recipientId_notificationId"');
      expect(winning(marks)).not.toContain("COLLSCAN");
      expect(Math.max(...valuesOf(marks, "totalDocsExamined").map(Number))).toBeLessThanOrEqual(
        limit,
      );
    }
  });
});

describe("when a read mark can't be written", () => {
  it("fails the mark rather than counting it done; only an existing mark is ignored", async () => {
    const owner = await addMember(root, org);
    const caps = await capsFor(sessionFor(owner.authUserId));
    const first = await addNotice(owner.authUserId);
    await addNotice(owner.authUserId);
    // Every insert refused by a validator, which is not a duplicate.
    await root.command({
      collMod: collections.notificationReads,
      validator: { $jsonSchema: { required: ["neverPresent"] } },
    });
    try {
      await expect(markNoticeRead(caps, first)).rejects.toBeInstanceOf(DataUnavailable);
      await expect(markAllNoticesRead(caps)).rejects.toBeInstanceOf(DataUnavailable);
    } finally {
      await notificationsMigration.up(await db.connectAdmin());
    }
    expect(await marksOf(owner.authUserId)).toHaveLength(0);
    expect(await markAllNoticesRead(caps)).toEqual({ marked: 2 });
  });
});

describe("when duplicates and a write-concern failure come together", () => {
  it("fails mark-all rather than counting the marks done", async () => {
    const owner = await addMember(root, org);
    const first = await addNotice(owner.authUserId);
    await addNotice(owner.authUserId);
    const reads = root.collection<Document>(collections.notificationReads);
    // The driver's own error for a duplicate, as an unordered insert throws it.
    const mark = { _id: hash(), notificationId: first, recipientId: owner.authUserId };
    const duplicate = await reads.insertMany([mark, mark] as never[], { ordered: false }).then(
      () => undefined,
      (error: unknown) => error as Document,
    );
    await reads.deleteOne({ _id: mark._id as never });
    expect(duplicate?.result?.getWriteConcernError()).toBeUndefined();
    const prototype = Object.getPrototypeOf(reads) as { insertMany: (...args: never[]) => unknown };
    const insertMany = prototype.insertMany;
    // The same insert, then the error the driver throws when a write-concern failure comes with
    // its write errors: the failure only in the result, never as the error's own property.
    const spy = vi.spyOn(prototype, "insertMany").mockImplementation(async function (
      this: unknown,
      ...args: never[]
    ) {
      const failed = await (insertMany.apply(this, args) as Promise<unknown>).then(
        () => undefined,
        (error: unknown) => error as Document,
      );
      const raw = { ...failed!.result.getRawResponse() };
      raw.writeConcernErrors = [{ code: 64, errmsg: "waiting for replication timed out" }];
      type Made = new (first: Document, second: unknown) => Document;
      const result = new (failed!.result.constructor as Made)(raw, false);
      throw new (failed!.constructor as Made)(
        { message: failed!.message, code: failed!.code, writeErrors: failed!.writeErrors },
        result,
      );
    });
    const client = createMongoClient(process.env.MONGODB_NOTICES_URL!);
    try {
      const service = createNotificationService({ client, database: db.name });
      // One mark exists, so the insert meets a duplicate as well.
      await service.markRead(actingUser({ userId: owner.authUserId }), first);
      const failure = await service.markAllRead(actingUser({ userId: owner.authUserId })).then(
        () => undefined,
        (error: unknown) => error as Document,
      );
      expect(failure?.writeConcernError).toBeUndefined();
      expect(failure?.result.getWriteConcernError()).toBeTruthy();
    } finally {
      spy.mockRestore();
      await client.close();
    }
  });
});

describe("when the notices can't be read", () => {
  it("each read and mark is DataUnavailable, so the bell hides and the page stays", async () => {
    database.stub = () => {
      throw new Error("unreachable");
    };
    await expect(myNotifications(employeeCaps)).rejects.toBeInstanceOf(DataUnavailable);
    await expect(unreadCount(employeeCaps)).rejects.toBeInstanceOf(DataUnavailable);
  });

  it("refuses anything but resolved capabilities before any read", async () => {
    const forged = { ...employeeCaps } as Capabilities;
    await expect(myNotifications(forged)).rejects.toBeInstanceOf(TypeError);
    await expect(unreadCount(forged)).rejects.toBeInstanceOf(TypeError);
    await expect(markNoticeRead(forged, hash())).rejects.toBeInstanceOf(TypeError);
    await expect(markAllNoticesRead(forged)).rejects.toBeInstanceOf(TypeError);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
