import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { inboxCountCap, openGroupCount } from "@/lib/data/access/inbox";
import { ReadRefused } from "@/lib/data/access/people";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";

import { addMember, addOrg, capsFor, sessionFor, useAppDatabase } from "./access/fixtures";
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
 * The admin header's inbox count: HR only, open groups only, capped so the read stays small, and
 * read by ids alone through the groups' state index.
 */

let db: TestDatabase;
let root: Db;
let hrCaps: Capabilities;
let employeeCaps: Capabilities;
let managerCaps: Capabilities;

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
  await root.collection(collections.questionGroups).deleteMany({});
});

const groups = () => root.collection(collections.questionGroups);

async function addGroups(count: number, state: "open" | "resolved" = "open") {
  if (count === 0) return;
  const now = new Date();
  await groups().insertMany(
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

describe("the inbox count", () => {
  it("is HR's alone", async () => {
    await addGroups(2);
    await expect(openGroupCount(employeeCaps)).rejects.toBeInstanceOf(ReadRefused);
    await expect(openGroupCount(managerCaps)).rejects.toBeInstanceOf(ReadRefused);
    await expect(openGroupCount({ ...hrCaps } as never)).rejects.toThrow(TypeError);
  });

  it("counts open groups up to the cap, and says when there are more", async () => {
    expect(inboxCountCap).toBe(10);
    expect(await openGroupCount(hrCaps)).toEqual({ count: 0, more: false });
    await addGroups(10);
    expect(await openGroupCount(hrCaps)).toEqual({ count: 10, more: false });
    await addGroups(1);
    expect(await openGroupCount(hrCaps)).toEqual({ count: 10, more: true });
    await addGroups(30);
    expect(await openGroupCount(hrCaps)).toEqual({ count: 10, more: true });
  });

  it("leaves resolved groups out", async () => {
    await addGroups(3);
    await addGroups(20, "resolved");
    expect(await openGroupCount(hrCaps)).toEqual({ count: 3, more: false });
  });

  it("reads ids only, through the state index, with a time limit, examining no more than the cap and one", async () => {
    await addGroups(40);
    await addGroups(200, "resolved");
    const sent: { name: string; filter: Document; options: Document }[] = [];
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
    try {
      await openGroupCount(hrCaps);
    } finally {
      database.stub = undefined;
    }

    expect(sent).toHaveLength(1);
    const [{ name, filter, options }] = sent;
    expect(name).toBe(collections.questionGroups);
    expect(options.projection).toEqual({ _id: 1 });
    expect(options.maxTimeMS).toBeGreaterThan(0);
    // The explain runs without the time limit, so a slow machine can't fail it.
    const rest = Object.fromEntries(Object.entries(options).filter(([key]) => key !== "maxTimeMS"));
    const plan = await root
      .collection(name)
      .find(filter, rest as never)
      .explain("executionStats");
    expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain("state_updatedOn");
    expect(plan.executionStats.totalDocsExamined).toBeLessThanOrEqual(inboxCountCap + 1);
    expect(plan.executionStats.totalKeysExamined).toBeLessThanOrEqual(inboxCountCap + 2);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
