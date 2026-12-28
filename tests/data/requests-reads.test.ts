import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import { getForm, listForms } from "@/lib/data/access/forms";
import { getMyRequest, listMyRequests, myRequestsPageSize } from "@/lib/data/access/requests";
import { getDatabase } from "@/lib/data/internal/client";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";

import type { TestDatabase } from "./support";
import {
  addMember,
  addOrg,
  capsFor,
  useAppDatabase,
  type Org,
  sessionFor,
} from "./access/fixtures";

/*
 * The reads a member makes of forms and of their own requests: a slug or id the viewer may not
 * use answers exactly as a missing one, a page of requests is bounded and resumes where it ended,
 * the requester never sees a decider or the submit key, and every read is served by an index.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
const v = {} as Record<"employee" | "colleague" | "hr", Capabilities>;
let employeeAccount: string;
let employeePerson: unknown;
const form = {} as Record<"all" | "other" | "retired", { formId: unknown; versionId: unknown }>;

const field = { key: "note", label: "Note", type: "text", required: true, maxLength: 200 };

async function addForm(slug: string, audiences: string[], status = "active") {
  const formId = org.newId();
  const versionId = org.newId();
  const at = new Date();
  await root.collection<Document>(collections.formVersions).insertOne({
    _id: versionId as never,
    formId,
    number: 1,
    title: `Form ${slug}`,
    description: "",
    audiences,
    chain: ["hr"],
    fields: [field],
    publishedAt: at,
  });
  await root.collection<Document>(collections.forms).insertOne({
    _id: formId as never,
    slug,
    status,
    current: { versionId, number: 1 },
    createdAt: at,
    updatedAt: at,
  });
  return { formId, versionId };
}

/** A pending request of the employee's, submitted at this time, as the request service writes it. */
async function addRequest(submittedAt: Date, answers = true): Promise<string> {
  const id = randomUUID();
  const shared = {
    formId: form.all.formId,
    formVersionId: form.all.versionId,
    requesterId: employeeAccount,
    requesterPersonId: employeePerson,
  };
  await root
    .collection<Document>(collections.requestRecords)
    .insertOne({ _id: id as never, ...shared, formNumber: 1, submittedAt });
  if (answers) {
    await root
      .collection<Document>(collections.requestAnswers)
      .insertOne({ _id: id as never, values: { note: "A made-up reason" } });
  }
  await root.collection<Document>(collections.requests).insertOne({
    _id: id as never,
    ...shared,
    chain: ["hr"],
    state: "pending",
    step: 0,
    currentKind: "hr",
    steps: [{ kind: "hr", state: "pending" }],
    submitKey: randomUUID().replaceAll("-", ""),
    version: 1,
    submittedAt,
    updatedAt: submittedAt,
  });
  return id;
}

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  org = await addOrg(root);
  const employee = await addMember(root, org, {});
  const colleague = await addMember(root, org, {});
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  employeeAccount = employee.authUserId;
  employeePerson = employee.person._id;
  v.employee = await capsFor(sessionFor(employee.authUserId));
  v.colleague = await capsFor(sessionFor(colleague.authUserId));
  v.hr = await capsFor(sessionFor(hr.authUserId));
  form.all = await addForm("leave-request", ["all"]);
  form.other = await addForm("elsewhere", [String(org.newId())]);
  form.retired = await addForm("old-form", ["all"], "retired");
});

afterAll(async () => {
  await getDatabase().client.close();
  await db?.drop();
});

describe("a form is reached only by a slug the viewer may use", () => {
  it("opens an active form for the viewer's audience at its current version", async () => {
    const opened = await getForm(v.employee, "leave-request");
    expect(opened).toMatchObject({
      slug: "leave-request",
      formId: String(form.all.formId),
      versionId: String(form.all.versionId),
      number: 1,
      chain: ["hr"],
      fields: [field],
    });
  });

  it.each([
    ["an unknown slug", "no-such-form"],
    ["a retired form", "old-form"],
    ["another department's form", "elsewhere"],
    ["a path", "../leave-request"],
    ["a slug with a slash", "leave-request/1"],
    ["capitals", "Leave-Request"],
    ["one character", "a"],
    ["61 characters", "a".repeat(61)],
    ["an operator object", { $ne: null }],
    ["a number", 7],
    ["nothing", undefined],
  ])("answers %s exactly as a missing form", async (_, slug) => {
    expect(await getForm(v.employee, slug)).toBeNull();
    expect(await getForm(v.hr, slug)).toBeNull();
  });

  it("shows HR another department's form no more than anyone else", async () => {
    const slugs = (await listForms(v.hr)).map((listed) => listed.slug);
    expect(slugs).toEqual(["leave-request"]);
  });

  it("follows the current version when a newer one is published", async () => {
    const versionId = org.newId();
    await root.collection<Document>(collections.formVersions).insertOne({
      _id: versionId as never,
      formId: form.all.formId,
      number: 2,
      title: "Form leave-request, second version",
      description: "",
      audiences: ["all"],
      chain: ["hr"],
      fields: [field],
      publishedAt: new Date(),
    });
    await root
      .collection(collections.forms)
      .updateOne(
        { _id: form.all.formId as never },
        { $set: { current: { versionId, number: 2 } } },
      );
    try {
      expect(await getForm(v.employee, "leave-request")).toMatchObject({
        versionId: String(versionId),
        number: 2,
      });
      expect(await listForms(v.employee)).toEqual([
        { slug: "leave-request", title: "Form leave-request, second version", description: "" },
      ]);
    } finally {
      await root
        .collection(collections.forms)
        .updateOne(
          { _id: form.all.formId as never },
          { $set: { current: { versionId: form.all.versionId, number: 1 } } },
        );
    }
  });
});

describe("my requests", () => {
  const ids: string[] = [];
  const base = Date.UTC(2026, 10, 1);

  beforeAll(async () => {
    // Two pages and a bit, two of them in the same millisecond, so the id settles the order.
    for (let i = 0; i < myRequestsPageSize * 2 + 3; i += 1) {
      ids.push(await addRequest(new Date(base + Math.min(i, myRequestsPageSize * 2 + 1) * 60_000)));
    }
  });

  it("lists every request once, newest first, a bounded page at a time", async () => {
    const seen: string[] = [];
    let cursor: string | null | undefined;
    let pages = 0;
    do {
      const page = await listMyRequests(v.employee, cursor);
      expect(page.requests.length).toBeLessThanOrEqual(myRequestsPageSize);
      seen.push(...page.requests.map((request) => request.id));
      cursor = page.next;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(ids.length);
    expect([...seen].sort()).toEqual([...ids].sort());
  });

  it("starts at the first page for a malformed cursor", async () => {
    const first = await listMyRequests(v.employee);
    for (const cursor of [
      "x",
      "1.2",
      { $gt: "" },
      `${Date.now()}.not-a-uuid-at-all-0000000000000000`,
    ]) {
      expect(await listMyRequests(v.employee, cursor)).toEqual(first);
    }
  });

  it("shows another member none of them", async () => {
    expect(await listMyRequests(v.colleague)).toEqual({ requests: [], next: null });
    expect(await listMyRequests(v.hr)).toEqual({ requests: [], next: null });
  });

  it("answers another person's request, a missing one and a malformed id alike", async () => {
    const own = ids[0]!;
    expect(await getMyRequest(v.employee, own)).not.toBeNull();
    for (const [viewer, id] of [
      [v.colleague, own],
      [v.hr, own],
      [v.employee, randomUUID()],
      [v.employee, own.toUpperCase()],
      [v.employee, `${own} `],
      [v.employee, { $ne: null }],
    ] as const) {
      expect(await getMyRequest(viewer, id)).toBeNull();
    }
  });

  it("never shows the submit key or who decided", async () => {
    const opened = await getMyRequest(v.employee, ids[0]!);
    const text = JSON.stringify(opened);
    expect(text).not.toMatch(/submitKey|deciderId|deciderPersonId|requesterId/);
    expect(opened).toMatchObject({ waitingOn: "hr", answers: { note: "A made-up reason" } });
  });

  it("shows the request without answers once they are removed", async () => {
    const id = await addRequest(new Date(base - 86_400_000), false);
    expect(await getMyRequest(v.employee, id)).toMatchObject({ answers: null, decisions: [] });
  });
});

/*
 * The profiler records the plan the server chose for exactly the access layer's own queries:
 * each must use an index, and never scan the collection.
 */
describe("every read is served by an index", () => {
  async function plansOf(read: () => Promise<unknown>): Promise<Document[]> {
    await root.command({ profile: 0 });
    await root
      .collection("system.profile")
      .drop()
      .catch(() => undefined);
    await root.command({ profile: 2 });
    try {
      await read();
    } finally {
      await root.command({ profile: 0 });
    }
    return root
      .collection<Document>("system.profile")
      .find({ ns: { $regex: `^${db.name}\\.` }, op: "query" })
      .toArray();
  }

  it.each([
    ["the catalog", () => listForms(v.employee)],
    ["a form", () => getForm(v.employee, "leave-request")],
    ["a page of my requests", () => listMyRequests(v.employee)],
    [
      "one of my requests",
      async () => getMyRequest(v.employee, (await listMyRequests(v.employee)).requests[0]!.id),
    ],
  ])("%s", async (_, read) => {
    const plans = await plansOf(read);
    expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) {
      expect(plan.planSummary, String(plan.ns)).toMatch(/IXSCAN|IDHACK|EXPRESS_IXSCAN/);
      expect(plan.planSummary, String(plan.ns)).not.toMatch(/COLLSCAN/);
      expect(plan.command?.maxTimeMS, String(plan.ns)).toBeGreaterThan(0);
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
