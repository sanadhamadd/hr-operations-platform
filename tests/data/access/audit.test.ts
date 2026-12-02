import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import { listHistory } from "@/lib/data/access/audit";
import { ReadRefused } from "@/lib/data/access/people";
import { getDatabase } from "@/lib/data/internal/client";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { resolveCapabilities, type Capabilities } from "@/lib/data/internal/policy";

import type { TestDatabase } from "../support";
import { addMember, addOrg, useAppDatabase, type Org, sessionFor } from "./fixtures";

let db: TestDatabase;
let root: Db;
let org: Org;
let subject: { authUserId: string; person: Document };
const viewers = {} as Record<"employee" | "manager" | "hr" | "peopleHr", Capabilities>;

function event(target: Document, at: string, after: Document): Document {
  return {
    at: new Date(at),
    actor: { kind: "cli" },
    action: "person.update",
    target,
    before: { version: 1 },
    after,
    requestId: "req-audit-test",
  };
}

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  org = await addOrg(root);
  subject = await addMember(root, org);
  for (const [kind, membership] of Object.entries({
    employee: {},
    manager: { role: "manager" },
    hr: { role: "hr", permissions: [] },
    peopleHr: { role: "hr", permissions: ["people.manage"] },
  })) {
    const member = await addMember(root, org, membership);
    viewers[kind as keyof typeof viewers] = await resolveCapabilities(
      sessionFor(member.authUserId),
    );
  }

  const personTarget = { type: "person", id: subject.person._id };
  await root.collection<Document>(collections.auditEvents).insertMany([
    event(personTarget, "2026-02-01T09:00:00Z", { version: 2, departmentId: org.departmentId }),
    event(personTarget, "2026-03-01T09:00:00Z", { version: 3, changed: ["jobTitle"] }),
    event({ type: "membership", id: subject.authUserId }, "2026-02-15T09:00:00Z", {
      role: "manager",
    }),
  ]);
});

afterAll(async () => {
  await getDatabase().client.close();
  await db?.drop();
});

describe("listHistory", () => {
  it.each(["hr", "peopleHr"] as const)(
    "gives %s a person's history, newest first, with string ids",
    async (viewer) => {
      const { events: history, next } = await listHistory(viewers[viewer], [
        { type: "person", id: String(subject.person._id) },
      ]);

      expect(history.map((entry) => entry.after.version)).toEqual([3, 2]);
      expect(history[1]?.after.departmentId).toBe(String(org.departmentId));
      expect(history[0]?.target).toEqual({ type: "person", id: String(subject.person._id) });
      expect(typeof history[0]?.id).toBe("string");
      expect(next).toBeNull();
    },
  );

  it("gives HR a membership's history", async () => {
    const { events: history } = await listHistory(viewers.hr, [
      { type: "membership", id: subject.authUserId },
    ]);
    expect(history).toHaveLength(1);
    expect(history[0]?.after).toEqual({ role: "manager" });
  });

  it.each(["employee", "manager"] as const)("is refused to %s", async (viewer) => {
    await expect(
      listHistory(viewers[viewer], [{ type: "person", id: String(subject.person._id) }]),
    ).rejects.toBeInstanceOf(ReadRefused);
  });

  it.each([0, 201])("refuses a limit of %s", async (limit) => {
    await expect(
      listHistory(viewers.hr, [{ type: "person", id: String(subject.person._id) }], { limit }),
    ).rejects.toBeInstanceOf(ReadRefused);
  });

  it.each([
    { type: "person", id: "not-an-id" },
    { type: "membership", id: { $ne: null } },
    { type: "policy", id: String(subject?.person?._id ?? "") },
  ])("finds nothing for %o", async (target) => {
    expect(await listHistory(viewers.hr, [target] as never)).toEqual({ events: [], next: null });
  });

  it("never sends an object that only looks like an id to the query (Hunter T5a2 L1)", async () => {
    const lookalike = { $ne: null, toString: () => subject.authUserId };
    expect(await listHistory(viewers.hr, [{ type: "membership", id: lookalike }] as never)).toEqual(
      { events: [], next: null },
    );
  });

  it.each([[[]], [[1, 2, 3]], ["not a list"]])("refuses a target list of %o", async (targets) => {
    await expect(listHistory(viewers.hr, targets as never)).rejects.toBeInstanceOf(ReadRefused);
  });

  it("refuses forged capabilities", async () => {
    const forged = Object.freeze({ ...viewers.hr }) as Capabilities;
    await expect(
      listHistory(forged, [{ type: "person", id: String(subject.person._id) }]),
    ).rejects.toThrow(/capabilities/);
    await expect(listHistory(forged, [] as never, { before: "%%%" })).rejects.toThrow(
      /capabilities/,
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
