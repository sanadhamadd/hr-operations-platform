import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  createRequestService,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";

import { addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import {
  as,
  expectReconciled,
  http,
  publish,
  refused,
  requestDoc,
  requestOf,
  written,
  type Member,
  type Published,
} from "./request-fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * A page's post after the request moved on, and the same post sent twice, for the actions the
 * other request tests don't repeat: a reject, a skip and a close. A post bound to a version or step
 * the request isn't at is refused as changed and writes nothing; the actor's own identical repeat
 * answers success and writes nothing more; anyone else's post for a step already decided is
 * already decided. And a pending request stays withdrawable after its form is retired.
 */

let db: TestDatabase;
let root: Db;
let admin: Db;
let org: Org;
let service: RequestService;
let managerFirst: Published;
let hrOnly: Published;
let boss: Member;
let hrOne: Member;
let hrTwo: Member;

const start = new Date("2027-03-01T09:00:00Z");
const reason = { reason: "Moved on: no manager to approve it.", requestId: "req-repeat" };

const addReport = (manager: Member = boss) =>
  addMember(root, org, {}, { managerId: manager.person._id });
const wrote = (id: string) => written(root, id);
const skip = (id: string, version = 1) => ({
  requestId: id,
  version,
  stepIndex: 0 as const,
  stepKind: "manager" as const,
});
const close = (id: string, version: number, stepIndex: number, kind: "manager" | "hr") => ({
  requestId: id,
  version,
  stepIndex,
  stepKind: kind,
});

/**
 * A request whose requester's manager has since been terminated, so that on a manager-first form
 * HR may skip its manager step.
 */
async function stranded(form: Published = managerFirst): Promise<string> {
  const manager = await addMember(root, org, { role: "manager" });
  const id = await requestOf(service, root, await addReport(manager), form);
  await root.collection(collections.people).updateOne({ _id: manager.person._id } as Document, {
    $set: { employmentStatus: "terminated", leftOn: start },
  });
  return id;
}

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const requestsDb = await db.as("requests");
  admin = await db.as("admin");
  org = await addOrg(root);
  service = createRequestService({
    client: requestsDb.client,
    database: db.name,
    now: () => start,
  });
  boss = await addMember(root, org, { role: "manager" });
  hrOne = await addMember(root, org, { role: "hr", permissions: [] });
  hrTwo = await addMember(root, org, { role: "hr", permissions: [] });
  managerFirst = await publish(root, org, start);
  hrOnly = await publish(root, org, start, true);
}, 180_000);

afterAll(async () => {
  if (admin) await expectReconciled(admin);
  await db?.drop();
});

describe("a skip from a page the request doesn't match (F23)", () => {
  it("is refused as changed, writing nothing, for a version the request isn't at", async () => {
    const id = await stranded();
    await refused(service.skipManagerStep(as(hrOne), skip(id, 2), reason), "changed");
    expect(await wrote(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
    expect(await requestDoc(root, id)).toMatchObject({ state: "pending", step: 0, version: 1 });
  });

  it("is refused as changed, writing nothing, when the request's step isn't a manager step", async () => {
    // The page bound a manager step; this request's first step is HR's. Its requester has no
    // active manager, so only the step tells this post apart from one HR may make.
    const id = await stranded(hrOnly);
    await refused(service.skipManagerStep(as(hrOne), skip(id), reason), "changed");
    expect(await wrote(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
    expect(await requestDoc(root, id)).toMatchObject({ state: "pending", step: 0, version: 1 });
  });
});

describe("the same post sent twice (F23)", () => {
  it("answers a manager's identical repeat of a reject with success, writing nothing more", async () => {
    const id = await requestOf(service, root, await addReport(), managerFirst);
    const reject = {
      requestId: id,
      version: 1,
      stepIndex: 0,
      stepKind: "manager" as const,
      outcome: "rejected" as const,
    };
    const note = { note: "Not this week.", ...http };
    expect(await service.decideManagerStep(as(boss), reject, note)).toEqual({ version: 2 });
    const once = await wrote(id);
    expect(once).toMatchObject({ decisions: 1, notes: 1, audits: 1 });
    expect(await service.decideManagerStep(as(boss), reject, note)).toEqual({ version: 2 });
    expect(await wrote(id)).toEqual(once);
    expect(await requestDoc(root, id)).toMatchObject({ state: "rejected", version: 2 });
  });

  it("answers an HR member's identical repeat of a skip with success, writing nothing more", async () => {
    const id = await stranded();
    expect(await service.skipManagerStep(as(hrOne), skip(id), reason)).toEqual({ version: 2 });
    const once = await wrote(id);
    expect(once).toMatchObject({ decisions: 1, notes: 1, audits: 1 });
    expect(await service.skipManagerStep(as(hrOne), skip(id), reason)).toEqual({ version: 2 });
    expect(await wrote(id)).toEqual(once);
    // Another HR member's post from the same page finds the step already moved on.
    await refused(service.skipManagerStep(as(hrTwo), skip(id), reason), "already_decided");
    expect(await wrote(id)).toEqual(once);
    expect(await requestDoc(root, id)).toMatchObject({ state: "pending", step: 1, version: 2 });
  });

  it("answers an HR member's identical repeat of a close with success, writing nothing more", async () => {
    const id = await requestOf(service, root, await addReport(), hrOnly);
    const binding = close(id, 1, 0, "hr");
    expect(await service.closeRequest(as(hrOne), binding, reason)).toEqual({ version: 2 });
    const once = await wrote(id);
    expect(once).toMatchObject({ decisions: 1, notes: 1, audits: 1 });
    expect(await service.closeRequest(as(hrOne), binding, reason)).toEqual({ version: 2 });
    expect(await wrote(id)).toEqual(once);
    await refused(service.closeRequest(as(hrTwo), binding, reason), "already_decided");
    expect(await wrote(id)).toEqual(once);
    expect(await requestDoc(root, id)).toMatchObject({ state: "closed", version: 2 });
  });
});

describe("a pending request whose form is retired (F26)", () => {
  it("can still be withdrawn by its requester", async () => {
    const form = await publish(root, org, start);
    const employee = await addReport();
    const id = await requestOf(service, root, employee, form);
    const ObjectIdClass = (employee.person._id as object).constructor as new (
      hex: string,
    ) => unknown;
    const retired = await root
      .collection(collections.forms)
      .updateOne({ _id: new ObjectIdClass(form.formId) } as Document, {
        $set: { status: "retired" },
      });
    // The form really is retired: an update that matched nothing would leave it active.
    expect(retired.modifiedCount).toBe(1);
    expect(await service.withdraw(as(employee), { requestId: id, version: 1 }, http)).toEqual({
      version: 2,
    });
    expect(await requestDoc(root, id)).toMatchObject({ state: "withdrawn", step: null });
    expect(await wrote(id)).toEqual({ decisions: 1, notes: 0, audits: 1, events: 1 });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
