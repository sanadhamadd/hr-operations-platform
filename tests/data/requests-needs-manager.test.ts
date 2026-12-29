import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import { hrQueue, requestForDecision } from "@/lib/data/access/approvals";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";
import {
  createRequestService,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";

import {
  addMember,
  addOrg,
  capsFor,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./access/fixtures";
import { publish, requestOf, type Member, type Published } from "./request-fixtures";
import type { TestDatabase } from "./support";

/*
 * HR's "needs a manager" flag on a request waiting at its manager step, for every way the
 * requester can be left without an active manager after submitting: the manager is terminated,
 * disabled, demoted or loses their account, or the requester's manager is cleared. Each is
 * flagged, and offered to HR to skip, in the opened request and in HR's queue; a request whose
 * manager is still active is neither.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
let service: RequestService;
let form: Published;
let hr: Capabilities;

const start = new Date("2027-03-01T09:00:00Z");

type Pending = { id: string; manager: Member; employee: Member };

/** A request waiting at the manager step of a report of a new manager. */
async function pendingWithManager(): Promise<Pending> {
  const manager = await addMember(root, org, { role: "manager" });
  const employee = await addMember(root, org, {}, { managerId: manager.person._id });
  const id = await requestOf(service, root, employee, form);
  return { id, manager, employee };
}

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const requestsDb = await db.as("requests");
  org = await addOrg(root);
  service = createRequestService({
    client: requestsDb.client,
    database: db.name,
    now: () => start,
  });
  const member = await addMember(root, org, { role: "hr", permissions: [] });
  hr = await capsFor(sessionFor(member.authUserId));
  form = await publish(root, org, start);
}, 180_000);

afterAll(async () => {
  await db?.drop();
});

describe("a manager step left without an active manager (F21)", () => {
  const people = (_id: unknown, set: Document) =>
    root.collection(collections.people).updateOne({ _id } as Document, { $set: set });
  const membership = (manager: Member, set: Document) =>
    root
      .collection(collections.memberships)
      .updateOne({ _id: manager.authUserId } as Document, { $set: set });

  it.each([
    [
      "the manager is terminated",
      ({ manager }: Pending) =>
        people(manager.person._id, { employmentStatus: "terminated", leftOn: start }),
    ],
    [
      "the manager is disabled",
      ({ manager }: Pending) => membership(manager, { status: "disabled" }),
    ],
    ["the manager is demoted", ({ manager }: Pending) => membership(manager, { role: "employee" })],
    [
      "the manager has no account",
      ({ manager }: Pending) =>
        root.collection(collections.memberships).deleteOne({ _id: manager.authUserId } as Document),
    ],
    [
      "the requester's manager is cleared",
      ({ employee }: Pending) => people(employee.person._id, { managerId: null }),
    ],
  ] as const)("is flagged for HR, who may skip it, when %s", async (_name, change) => {
    const pending = await pendingWithManager();
    await change(pending);
    expect(await requestForDecision(hr, pending.id)).toMatchObject({
      stepKind: "manager",
      needsManager: true,
      requesterLeft: false,
      may: { approve: false, reject: false, skip: true, close: true },
    });
    const row = (await hrQueue(hr, { strandedOnly: true })).requests.find(
      (request) => request.id === pending.id,
    );
    expect(row).toMatchObject({ stepKind: "manager", needsManager: true, requesterLeft: false });
  });

  it("isn't flagged, or offered to HR to skip, while the manager is active", async () => {
    const pending = await pendingWithManager();
    expect(await requestForDecision(hr, pending.id)).toMatchObject({
      stepKind: "manager",
      needsManager: false,
      may: { skip: false },
    });
    // The queue's first page holds every stranded request this file makes (a handful, a page is
    // 50), so a request missing from it is not flagged, not merely on a later page.
    const stranded = await hrQueue(hr, { strandedOnly: true });
    expect(stranded.full).toBe(false);
    expect(stranded.requests.map((request) => request.id)).not.toContain(pending.id);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
