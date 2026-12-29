import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import { listLinkableForms } from "@/lib/data/access/faqs";
import { getForm, listForms } from "@/lib/data/access/forms";
import {
  hrQueue,
  managerQueue,
  managerStepScanLimit,
  queuePageSize,
  requestForDecision,
} from "@/lib/data/access/approvals";
import { getMyRequest, listMyRequests, myRequestsPageSize } from "@/lib/data/access/requests";
import { getDatabase } from "@/lib/data/internal/client";
import { collections } from "@/lib/data/internal/collections";
import { userNames } from "@/lib/data/internal/setup";
import type { Db, Document } from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";

import type { TestDatabase } from "./support";
import {
  addMember,
  addOrg,
  addPerson,
  capsFor,
  useAppDatabase,
  type Org,
  sessionFor,
} from "./access/fixtures";

/*
 * The reads a member makes of forms and of their own requests: a slug or id the viewer may not
 * use answers exactly as a missing one, a page of requests is bounded and resumes where it ended,
 * the requester never sees a decider or the submit key, and every read is served by an index.
 * The decision reads list only requests waiting on the viewer, flag manager steps that wait on
 * nobody, and open a request for a decider exactly as the matrix allows.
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
  return addPendingRequest(
    { authUserId: employeeAccount, personId: employeePerson },
    submittedAt,
    "hr",
    answers,
  );
}

/** A pending request of anyone's, waiting at this kind of step, with this id or a new one. */
async function addPendingRequest(
  requester: { authUserId: string; personId: unknown },
  submittedAt: Date,
  kind: "manager" | "hr",
  answers = true,
  id: string = randomUUID(),
): Promise<string> {
  const shared = {
    formId: form.all.formId,
    formVersionId: form.all.versionId,
    requesterId: requester.authUserId,
    requesterPersonId: requester.personId,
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
    chain: kind === "hr" ? ["hr"] : ["manager", "hr"],
    state: "pending",
    step: 0,
    currentKind: kind,
    steps:
      kind === "hr"
        ? [{ kind: "hr", state: "pending" }]
        : [
            { kind: "manager", state: "pending" },
            { kind: "hr", state: "waiting" },
          ],
    submitKey: randomUUID().replaceAll("-", ""),
    version: 1,
    submittedAt,
    updatedAt: submittedAt,
  });
  return id;
}

/** Removes these requests, their outlines and their answers. */
async function removeRequests(ids: string[]): Promise<void> {
  for (const name of [
    collections.requests,
    collections.requestRecords,
    collections.requestAnswers,
  ]) {
    await root.collection<Document>(name).deleteMany({ _id: { $in: ids as never[] } });
  }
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

describe("the decision reads", () => {
  const d = {} as Record<"manager" | "report" | "hr" | "otherHr", Capabilities>;
  let report: { authUserId: string; personId: unknown };
  let strandedId: string;
  let strandedAtHrId: string;
  let leftAtManagerId: string;
  let leftAtHrId: string;
  let leftAloneId: string;
  let decidedByHrId: string;
  let hrOwnId: string;
  let hrRehireId: string;
  const start = Date.UTC(2026, 9, 1);

  beforeAll(async () => {
    const manager = await addMember(root, org, { role: "manager" });
    const reportMember = await addMember(root, org, {}, { managerId: manager.person._id });
    const hr = await addMember(root, org, { role: "hr", permissions: [] });
    const otherHr = await addMember(root, org, { role: "hr", permissions: [] });
    d.otherHr = await capsFor(sessionFor(otherHr.authUserId));
    d.manager = await capsFor(sessionFor(manager.authUserId));
    d.report = await capsFor(sessionFor(reportMember.authUserId));
    d.hr = await capsFor(sessionFor(hr.authUserId));
    report = { authUserId: reportMember.authUserId, personId: reportMember.person._id };
    // A page and a half at the manager's step, newest last.
    for (let i = 0; i < queuePageSize + 5; i += 1) {
      await addPendingRequest(report, new Date(start + i * 60_000), "manager");
    }
    // A manager step whose manager has left, and the HR member's own request at the HR step.
    const leaver = await addPerson(root, org, { employmentStatus: "terminated" });
    const stranded = await addPerson(root, org, { managerId: leaver._id });
    strandedId = await addPendingRequest(
      { authUserId: randomUUID(), personId: stranded._id },
      new Date(start - 60_000),
      "manager",
    );
    // The same stranded person's request at the HR step: no manager step is waiting there.
    strandedAtHrId = await addPendingRequest(
      { authUserId: randomUUID(), personId: stranded._id },
      new Date(start - 30_000),
      "hr",
    );
    hrOwnId = await addPendingRequest(
      { authUserId: hr.authUserId, personId: hr.person._id },
      new Date(start - 120_000),
      "hr",
    );
    // The same HR member's request from an earlier account: still theirs, by person.
    hrRehireId = await addPendingRequest(
      { authUserId: randomUUID(), personId: hr.person._id },
      new Date(start - 110_000),
      "hr",
    );
    // A report who has left, with a request at their (still active) manager's step and one at HR's.
    const left = await addPerson(root, org, {
      managerId: manager.person._id,
      employmentStatus: "terminated",
    });
    const leftRequester = { authUserId: randomUUID(), personId: left._id };
    leftAtManagerId = await addPendingRequest(leftRequester, new Date(start - 180_000), "manager");
    leftAtHrId = await addPendingRequest(leftRequester, new Date(start - 170_000), "hr");
    // A leaver whose manager has left too: still closed, never moved on.
    const leftAlone = await addPerson(root, org, {
      managerId: leaver._id,
      employmentStatus: "terminated",
    });
    leftAloneId = await addPendingRequest(
      { authUserId: randomUUID(), personId: leftAlone._id },
      new Date(start - 160_000),
      "manager",
    );
    // A request at the HR step whose manager step this HR member decided, as the report's manager.
    decidedByHrId = await addPendingRequest(report, new Date(start - 90_000), "manager");
    await root.collection<Document>(collections.requests).updateOne(
      { _id: decidedByHrId as never },
      {
        $set: {
          step: 1,
          currentKind: "hr",
          steps: [
            { kind: "manager", state: "approved" },
            { kind: "hr", state: "pending" },
          ],
          version: 2,
        },
      },
    );
    await root.collection(collections.requestDecisions).insertOne({
      _id: org.newId() as never,
      requestId: decidedByHrId,
      stepIndex: 0,
      stepKind: "manager",
      outcome: "approved",
      deciderId: hr.authUserId,
      deciderPersonId: hr.person._id,
      sawVersion: 1,
      at: new Date(start - 80_000),
    } as never);
  });

  it("gives a manager their reports' requests, oldest first, a bounded page", async () => {
    const queue = await managerQueue(d.manager);
    expect(queue.requests).toHaveLength(queuePageSize);
    expect(queue.full).toBe(true);
    const times = queue.requests.map((request) => request.submittedAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(queue.requests.every((request) => request.stepKind === "manager")).toBe(true);
    expect(JSON.stringify(queue)).not.toMatch(/requesterId|submitKey|"note"|A made-up reason/);
  });

  it("gives an employee and HR an empty manager queue for people they don't manage", async () => {
    expect(await managerQueue(d.report)).toEqual({ requests: [], full: false });
    expect((await managerQueue(d.hr)).requests).toEqual([]);
  });

  it("lists for HR the manager steps HR must act on, and leaves out HR's own requests", async () => {
    const queue = await hrQueue(d.hr, { strandedOnly: true });
    expect(queue.requests.map((request) => request.id)).toEqual([
      leftAtManagerId,
      leftAloneId,
      strandedId,
    ]);
    expect(queue.requests[0]).toMatchObject({
      needsManager: false,
      requesterLeft: true,
      stepKind: "manager",
    });
    expect(queue.requests[2]).toMatchObject({
      needsManager: true,
      requesterLeft: false,
      stepKind: "manager",
    });
    const all = await hrQueue(d.hr);
    const ids = all.requests.map((request) => request.id);
    // By account and by person: an earlier account's request is still the viewer's own.
    expect(ids).not.toContain(hrOwnId);
    expect(ids).not.toContain(hrRehireId);
    expect((await hrQueue(d.otherHr)).requests.map((request) => request.id)).toContain(hrRehireId);
    // The report's requests have an active manager who is in the queue: not HR's to move on.
    expect(
      all.requests.some(
        (request) =>
          request.stepKind === "manager" && !request.needsManager && !request.requesterLeft,
      ),
    ).toBe(false);
    expect(await hrQueue(d.manager)).toEqual({ requests: [], full: false });
  });

  it("flags a stranded manager step however many manager steps come before it", async () => {
    // A full read of healthy manager steps, older than every other: the stranded ones come after.
    const boss = await addMember(root, org, { role: "manager" });
    const healthy = await addPerson(root, org, { managerId: boss.person._id });
    const requester = { authUserId: randomUUID(), personId: healthy._id };
    const ahead: string[] = [];
    for (let i = 0; i < managerStepScanLimit; i += 1) {
      ahead.push(await addPendingRequest(requester, new Date(start - 86_400_000 + i), "manager"));
    }
    try {
      const stranded = await hrQueue(d.hr, { strandedOnly: true });
      expect(stranded.requests.map((request) => request.id)).toEqual([
        leftAtManagerId,
        leftAloneId,
        strandedId,
      ]);
      const row = (await hrQueue(d.hr)).requests.find((request) => request.id === strandedId);
      expect(row).toMatchObject({ needsManager: true, stepKind: "manager" });
    } finally {
      for (const name of [
        collections.requests,
        collections.requestRecords,
        collections.requestAnswers,
      ]) {
        await root.collection<Document>(name).deleteMany({ _id: { $in: ahead as never[] } });
      }
    }
  });

  it("returns each stuck request at a batch edge inside one millisecond exactly once", async () => {
    const leaver = await addPerson(root, org, { employmentStatus: "terminated" });
    const stuck = await addPerson(root, org, { managerId: leaver._id });
    const boss = await addMember(root, org, { role: "manager" });
    const healthy = await addPerson(root, org, { managerId: boss.person._id });
    const by = (person: Document) => ({ authUserId: randomUUID(), personId: person._id });
    const base = Date.UTC(2026, 0, 1);
    const added: string[] = [];
    // Older than every other manager step: the first batch ends two places into the millisecond.
    for (let i = 0; i < managerStepScanLimit - 2; i += 1) {
      added.push(await addPendingRequest(by(healthy), new Date(base + i), "manager"));
    }
    // Five in one millisecond, ordered by id: the first batch's last place is s1, the next's first
    // is s2.
    const at = new Date(base + managerStepScanLimit);
    const [h1, s1, s2, s3, h2] = Array.from({ length: 5 }, () => randomUUID()).sort();
    for (const [id, person] of [
      [h1!, healthy],
      [s1!, stuck],
      [s2!, stuck],
      [s3!, stuck],
      [h2!, healthy],
    ] as const) {
      added.push(await addPendingRequest(by(person), at, "manager", true, id));
    }
    try {
      const ids = (await hrQueue(d.hr, { strandedOnly: true })).requests.map(
        (request) => request.id,
      );
      expect(ids).toEqual([s1, s2, s3, leftAtManagerId, leftAloneId, strandedId]);
    } finally {
      await removeRequests(added);
    }
  });

  it("lists a request moved on between the first two reads once, at the HR step", async () => {
    const leaver = await addPerson(root, org, { employmentStatus: "terminated" });
    const stuck = await addPerson(root, org, { managerId: leaver._id });
    const movingId = await addPendingRequest(
      { authUserId: randomUUID(), personId: stuck._id },
      new Date(Date.UTC(2026, 0, 2)),
      "manager",
    );
    // The first batch of manager steps is read, then the request moves on to the HR step, then the
    // HR steps are read: it is in both.
    type Cursor = { toArray: () => Promise<Document[]> };
    const prototype = Object.getPrototypeOf(getDatabase().collection(collections.requests)) as {
      find: (...args: unknown[]) => Cursor;
    };
    const find = prototype.find;
    let moved!: () => void;
    const hasMoved = new Promise<void>((resolve) => (moved = resolve));
    const spy = vi.spyOn(prototype, "find").mockImplementation(function (
      this: unknown,
      ...args: unknown[]
    ) {
      const cursor = find.apply(this, args);
      const filter = args[0] as Document | undefined;
      const toArray = cursor.toArray.bind(cursor);
      if (filter?.currentKind === "hr") {
        cursor.toArray = async () => {
          await hasMoved;
          return toArray();
        };
      } else if (filter?.currentKind === "manager" && !filter.$or) {
        cursor.toArray = async () => {
          const rows = await toArray();
          await root.collection<Document>(collections.requests).updateOne(
            { _id: movingId as never },
            {
              $set: {
                step: 1,
                currentKind: "hr",
                steps: [
                  { kind: "manager", state: "approved" },
                  { kind: "hr", state: "pending" },
                ],
              },
            },
          );
          moved();
          return rows;
        };
      }
      return cursor;
    });
    try {
      const listed = (await hrQueue(d.hr)).requests.filter((request) => request.id === movingId);
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ stepKind: "hr", needsManager: false });
    } finally {
      spy.mockRestore();
      await removeRequests([movingId]);
    }
  });

  it("never puts answers, notes or account ids in HR's queue", async () => {
    for (const queue of [await hrQueue(d.hr), await hrQueue(d.hr, { strandedOnly: true })]) {
      expect(queue.requests.length).toBeGreaterThan(0);
      expect(JSON.stringify(queue)).not.toMatch(/requesterId|submitKey|"note"|A made-up reason/);
    }
  });

  it("offers HR every action but skip on a leaver's request at the HR step", async () => {
    // The service lets HR decide it; requesterLeft is the page's warning.
    expect(await requestForDecision(d.hr, leftAtHrId)).toMatchObject({
      stepKind: "hr",
      requesterLeft: true,
      needsManager: false,
      may: { approve: true, reject: true, skip: false, close: true },
    });
  });

  it("flags a leaver's request at any step, and needsManager only on a manager step", async () => {
    const all = (await hrQueue(d.hr)).requests;
    const row = (id: string) => all.find((request) => request.id === id);
    expect(row(leftAtHrId)).toMatchObject({ stepKind: "hr", requesterLeft: true });
    expect(row(strandedAtHrId)).toMatchObject({ stepKind: "hr", needsManager: false });
    expect(row(strandedId)).toMatchObject({ needsManager: true });
    // No manager queue lists a leaver: a manager's direct reports are current people.
    expect((await managerQueue(d.manager)).requests.map((request) => request.id)).not.toContain(
      leftAtManagerId,
    );
  });

  it("offers HR the close, never the skip, for a leaver's request, whatever their manager", async () => {
    for (const id of [leftAtManagerId, leftAloneId]) {
      expect(await requestForDecision(d.hr, id)).toMatchObject({
        requesterLeft: true,
        needsManager: false,
        may: { approve: false, reject: false, skip: false, close: true },
      });
    }
    const row = (await hrQueue(d.hr)).requests.find((request) => request.id === leftAloneId);
    expect(row).toMatchObject({ requesterLeft: true, needsManager: false });
  });

  it("keeps the HR step from the HR member who decided the manager step", async () => {
    expect(await requestForDecision(d.hr, decidedByHrId)).toMatchObject({
      stepKind: "hr",
      may: { approve: false, reject: false, skip: false, close: true },
    });
    expect(await requestForDecision(d.otherHr, decidedByHrId)).toMatchObject({
      may: { approve: true, reject: true, skip: false, close: true },
    });
  });

  it("opens a request for its manager and HR, and answers anyone else as a missing one", async () => {
    const id = (await managerQueue(d.manager)).requests[0]!.id;
    expect(await requestForDecision(d.manager, id)).toMatchObject({
      may: { approve: true, reject: true, skip: false, close: false },
      requesterPersonId: null,
    });
    expect(await requestForDecision(d.hr, id)).toMatchObject({
      may: { approve: false, reject: false, skip: false, close: true },
    });
    for (const [viewer, target] of [
      [d.report, id],
      [v.colleague, id],
      [d.manager, randomUUID()],
      [d.manager, strandedId],
      [d.manager, { $ne: null }],
    ] as const) {
      expect(await requestForDecision(viewer, target)).toBeNull();
    }
  });

  it("lets HR read their own request but act on it in no way", async () => {
    expect(await requestForDecision(d.hr, hrOwnId)).toMatchObject({
      may: { approve: false, reject: false, skip: false, close: false },
    });
  });

  it("offers HR the skip only for a manager step that waits on nobody", async () => {
    expect(await requestForDecision(d.hr, strandedId)).toMatchObject({
      needsManager: true,
      may: { approve: false, reject: false, skip: true, close: true },
    });
  });

  /** A viewer's person id as stored: capabilities hold it as text. */
  const personIdOf = (id: string) => {
    const ObjectIdClass = (org.newId() as object).constructor as new (hex: string) => unknown;
    return new ObjectIdClass(id);
  };

  /** Moves a fresh request of the report's to the HR step, its manager step ended by `decider`. */
  async function atHrStepAfter(
    outcome: "approved" | "skipped",
    decider: Capabilities,
    at: number,
  ): Promise<string> {
    const id = await addPendingRequest(report, new Date(at), "manager");
    await root.collection<Document>(collections.requests).updateOne(
      { _id: id as never },
      {
        $set: {
          step: 1,
          currentKind: "hr",
          steps: [
            { kind: "manager", state: outcome },
            { kind: "hr", state: "pending" },
          ],
          version: 2,
        },
      },
    );
    await root.collection(collections.requestDecisions).insertOne({
      _id: org.newId() as never,
      requestId: id,
      stepIndex: 0,
      stepKind: "manager",
      outcome,
      deciderId: decider.authUserId,
      deciderPersonId: personIdOf(decider.personId),
      sawVersion: 1,
      at: new Date(at + 10_000),
    } as never);
    return id;
  }

  it("keeps the HR step from the HR member who skipped the manager step, and offers it to another", async () => {
    const id = await atHrStepAfter("skipped", d.hr, start - 400_000);
    expect(await requestForDecision(d.hr, id)).toMatchObject({
      stepKind: "hr",
      may: { approve: false, reject: false, skip: false, close: true },
    });
    expect(await requestForDecision(d.otherHr, id)).toMatchObject({
      stepKind: "hr",
      may: { approve: true, reject: true, skip: false, close: true },
    });
  });

  it("shows a manager their own note and every outcome, never HR's note or reason", async () => {
    const id = await addPendingRequest(report, new Date(start - 500_000), "manager");
    const managerDecision = org.newId();
    const hrDecision = org.newId();
    const ended = new Date(start - 480_000);
    await root.collection<Document>(collections.requests).updateOne(
      { _id: id as never },
      {
        $set: {
          state: "rejected",
          step: null,
          currentKind: null,
          steps: [
            { kind: "manager", state: "approved" },
            { kind: "hr", state: "rejected" },
          ],
          version: 3,
          finalAt: ended,
        },
      },
    );
    await root.collection(collections.requestDecisions).insertMany([
      {
        _id: managerDecision,
        requestId: id,
        stepIndex: 0,
        stepKind: "manager",
        outcome: "approved",
        deciderId: d.manager.authUserId,
        deciderPersonId: personIdOf(d.manager.personId),
        sawVersion: 1,
        at: new Date(start - 490_000),
      },
      {
        _id: hrDecision,
        requestId: id,
        stepIndex: 1,
        stepKind: "hr",
        outcome: "rejected",
        deciderId: d.hr.authUserId,
        deciderPersonId: personIdOf(d.hr.personId),
        sawVersion: 2,
        at: ended,
      },
    ] as never[]);
    await root.collection(collections.requestNotes).insertMany([
      { _id: managerDecision, requestId: id, note: "Fine by me." },
      { _id: hrDecision, requestId: id, note: "The budget for this is closed." },
    ] as never[]);

    const managerView = await requestForDecision(d.manager, id);
    expect(managerView?.decisions).toMatchObject([
      { stepKind: "manager", outcome: "approved", note: "Fine by me." },
      { stepKind: "hr", outcome: "rejected", note: null },
    ]);
    expect(JSON.stringify(managerView)).not.toContain("budget");
    expect((await requestForDecision(d.hr, id))?.decisions).toMatchObject([
      { note: "Fine by me." },
      { note: "The budget for this is closed." },
    ]);
  });

  it("leaves an anonymised report out of their manager's queue and decision page", async () => {
    // The schema makes every anonymised person terminated as well, so this case holds through the
    // report list and the current-person rule alike: neither may let them through.
    const boss = await addMember(root, org, { role: "manager" });
    const current = await addPerson(root, org, { managerId: boss.person._id });
    // An anonymised person is a terminated one with no name, email or account, by the schema.
    const anonymised = await addPerson(root, org, { managerId: boss.person._id });
    const listed = await addPendingRequest(
      { authUserId: randomUUID(), personId: current._id },
      new Date(start),
      "manager",
    );
    const hidden = await addPendingRequest(
      { authUserId: randomUUID(), personId: anonymised._id },
      new Date(start),
      "manager",
    );
    await root.collection(collections.people).updateOne({ _id: anonymised._id } as Document, {
      $set: {
        employmentStatus: "terminated",
        leftOn: new Date(start),
        anonymisedAt: new Date(start),
      },
      $unset: { name: "", workEmail: "", authUserId: "" },
    });
    const caps = await capsFor(sessionFor(boss.authUserId));
    expect((await managerQueue(caps)).requests.map((request) => request.id)).toEqual([listed]);
    expect(await requestForDecision(caps, listed)).not.toBeNull();
    expect(await requestForDecision(caps, hidden)).toBeNull();
  });
});

/*
 * The profiler records the plan the server chose for exactly the access layer's own queries:
 * each must use an index, and never scan the collection.
 */
describe("every read is served by an index", () => {
  /** The user the reads under test connect as; the fixtures and the profiler connect as root. */
  const appUser = () => `${userNames.app}@${db.name}`;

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
    const logged = await root
      .collection<Document>("system.profile")
      // A find is logged as a query and an aggregate as a command, so both are looked at.
      .find({
        ns: { $regex: `^${db.name}\\.` },
        $or: [{ op: "query" }, { op: "command", "command.aggregate": { $exists: true } }],
      })
      .toArray();
    // Only the client under test: the fixtures, the profiler and the server itself connect as
    // other users, so nothing of theirs that lands in the window is taken for one of these reads.
    return logged.filter((entry) => entry.user === appUser());
  }

  // Each case's reads, at least: a filter that caught nothing would otherwise pass. The two reads
  // of one request count the page of requests that finds it, too.
  it.each([
    ["the catalog", 2, () => listForms(v.employee)],
    ["a form", 2, () => getForm(v.employee, "leave-request")],
    ["the forms an FAQ may link", 1, () => listLinkableForms(v.hr)],
    ["a page of my requests", 2, () => listMyRequests(v.employee)],
    [
      "one of my requests",
      8,
      async () => getMyRequest(v.employee, (await listMyRequests(v.employee)).requests[0]!.id),
    ],
    ["HR's queue, with the needs-a-manager check", 7, () => hrQueue(v.hr)],
    [
      "a request opened by HR",
      11,
      async () => requestForDecision(v.hr, (await listMyRequests(v.employee)).requests[0]!.id),
    ],
  ] as const)("%s", async (_, reads, read) => {
    expectIndexed(await plansOf(read), reads);
  });

  it("the manager's queue, with the direct reports read", async () => {
    const boss = await addMember(root, org, { role: "manager" });
    const report = await addPerson(root, org, { managerId: boss.person._id });
    await addPendingRequest(
      { authUserId: randomUUID(), personId: report._id },
      new Date(Date.now() - 60_000),
      "manager",
    );
    const caps = await capsFor(sessionFor(boss.authUserId));
    expect((await managerQueue(caps)).requests).toHaveLength(1);
    expectIndexed(await plansOf(() => managerQueue(caps)), 4);
  });

  it("HR's queue a batch at a time, each read in index order, never sorted in memory", async () => {
    const boss = await addMember(root, org, { role: "manager" });
    const report = await addPerson(root, org, { managerId: boss.person._id });
    // Two batches and a bit of healthy manager steps ahead of every other, up to 300 in one
    // millisecond, so the batches resume by id within a time.
    const base = Date.UTC(2026, 0, 1);
    const ids = Array.from({ length: managerStepScanLimit * 2 + 34 }, () => randomUUID());
    await root.collection<Document>(collections.requests).insertMany(
      ids.map((id, index) => {
        const submittedAt = new Date(base + Math.floor(index / 300));
        return {
          _id: id as never,
          formId: form.all.formId,
          formVersionId: form.all.versionId,
          requesterId: randomUUID(),
          requesterPersonId: report._id,
          chain: ["manager", "hr"],
          state: "pending",
          step: 0,
          currentKind: "manager",
          steps: [
            { kind: "manager", state: "pending" },
            { kind: "hr", state: "waiting" },
          ],
          submitKey: randomUUID().replaceAll("-", ""),
          version: 1,
          submittedAt,
          updatedAt: submittedAt,
        };
      }),
    );
    try {
      const reads = await managerStepReadsOf(() => hrQueue(v.hr, { strandedOnly: true }));
      expect(reads.length).toBeGreaterThanOrEqual(3);
      for (const read of reads) {
        // Each batch reads about its own size from the index, whatever comes after it.
        expect(read.sorted, read.plan).toBe(false);
        expect(read.plan).toMatch(/IXSCAN \{ currentKind: 1, submittedAt: 1, _id: 1 \}/);
        expect(read.keys).toBeLessThanOrEqual(managerStepScanLimit + 2);
        expect(read.docs).toBeLessThanOrEqual(managerStepScanLimit);
      }
    } finally {
      await root
        .collection<Document>(collections.requests)
        .deleteMany({ _id: { $in: ids as never[] } });
    }
  });

  /**
   * HR's queue's reads of manager steps, each cursor's find and the batches after it together:
   * how many keys and documents it examined, whether it sorted in memory, and its plan.
   */
  async function managerStepReadsOf(read: () => Promise<unknown>) {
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
    const logged = await root
      .collection<Document>("system.profile")
      .find({
        ns: `${db.name}.${collections.requests}`,
        op: { $in: ["query", "getmore"] },
        user: appUser(),
      })
      .toArray();
    const later = (cursor: unknown) =>
      logged.filter((entry) => entry.op === "getmore" && String(entry.cursorid) === String(cursor));
    return logged
      .filter((entry) => entry.op === "query" && entry.command?.filter?.currentKind === "manager")
      .map((find) => {
        const all = [find, ...(find.cursorid ? later(find.cursorid) : [])];
        return {
          plan: String(find.planSummary),
          sorted: !!find.hasSortStage,
          keys: all.reduce((sum, entry) => sum + Number(entry.keysExamined ?? 0), 0),
          docs: all.reduce((sum, entry) => sum + Number(entry.docsExamined ?? 0), 0),
        };
      });
  }

  function expectIndexed(plans: Document[], reads: number) {
    expect(plans.length).toBeGreaterThanOrEqual(reads);
    for (const plan of plans) {
      // Names the read in a failure: its collection, operation and command, never a value.
      const read = `${String(plan.ns)} ${String(plan.op)} ${Object.keys(plan.command ?? {}).join(",")}`;
      expect(plan.planSummary, read).toMatch(/IXSCAN|IDHACK|EXPRESS_IXSCAN/);
      expect(plan.planSummary, read).not.toMatch(/COLLSCAN/);
      expect(plan.command?.maxTimeMS, read).toBeGreaterThan(0);
    }
  }
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
