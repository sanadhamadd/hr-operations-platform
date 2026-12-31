import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import { openRequestAnswers } from "@/lib/data/access/approvals";
import { formLinkFor } from "@/lib/data/access/forms";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  createRequestService,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";
import { reconcileRequests } from "@/lib/data/internal/reconcile-requests";
import { runRetention } from "@/lib/data/internal/retention";
import { userNames } from "@/lib/data/internal/setup";

import {
  addMember,
  addOrg,
  capsFor,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./access/fixtures";
import { as, http, publish, requestOf, type Member, type Published } from "./request-fixtures";
import type { TestDatabase } from "./support";

/*
 * The reads the other request tests leave out of "every read is served by an index": the request
 * service's own lookups inside its transactions, the form link an FAQ shows, a request opened by
 * its manager, and the retention and reconcile commands. The profiler records the plan the server
 * chose for each, as its own user. Every lookup must use an index and never scan a collection.
 * The two commands run outside a transaction, so each of their reads must also carry a time limit.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
let service: RequestService;
let managerFirst: Published;
let hrOnly: Published;
let boss: Member;
let hrOne: Member;
let hrTwo: Member;

const start = new Date("2027-03-01T09:00:00Z");
const reason = { reason: "Closed for the plan check.", requestId: "req-plans" };

const addReport = () => addMember(root, org, {}, { managerId: boss.person._id });
const binding = (
  requestId: string,
  version: number,
  stepIndex: number,
  kind: "manager" | "hr",
) => ({
  requestId,
  version,
  stepIndex,
  stepKind: kind,
});

/** The commands a read or a lookup sends; inserts and transaction commands have no plan. */
const lookupCommands = ["find", "aggregate", "count", "distinct", "findAndModify"];

/** Runs `work` with the profiler on, and returns what `user` sent that has a plan. */
async function plansOf(user: string, work: () => Promise<unknown>): Promise<Document[]> {
  await root.command({ profile: 0 });
  await root
    .collection("system.profile")
    .drop()
    .catch(() => undefined);
  await root.command({ profile: 2 });
  try {
    await work();
  } finally {
    await root.command({ profile: 0 });
  }
  const logged = await root
    .collection<Document>("system.profile")
    .find({ ns: { $regex: `^${db.name}\\.` }, user: `${user}@${db.name}` })
    .toArray();
  return logged.filter(
    (entry) =>
      entry.op === "query" ||
      entry.op === "update" ||
      entry.op === "remove" ||
      (entry.op === "command" &&
        lookupCommands.some((name) => entry.command?.[name] !== undefined)),
  );
}

/** Names a logged read in a failure: its collection, operation and command, never a value. */
const nameOf = (plan: Document) =>
  `${String(plan.ns)} ${String(plan.op)} ${Object.keys(plan.command ?? {}).join(",")}`;

function expectIndexed(plans: Document[], atLeast: number) {
  // A filter that caught nothing would otherwise pass.
  expect(plans.length).toBeGreaterThanOrEqual(atLeast);
  for (const plan of plans) {
    expect(plan.planSummary, nameOf(plan)).toMatch(/IXSCAN|IDHACK|EXPRESS|COUNT_SCAN/);
    expect(plan.planSummary, nameOf(plan)).not.toMatch(/COLLSCAN/);
  }
}

/** A command's reads also carry a time limit: they run outside any transaction's deadline. */
function expectTimeLimited(plans: Document[]) {
  const reads = plans.filter((plan) => plan.op === "query" || plan.op === "command");
  expect(reads.length).toBeGreaterThan(0);
  for (const plan of reads) {
    expect(plan.command?.maxTimeMS, nameOf(plan)).toBeGreaterThan(0);
  }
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
  boss = await addMember(root, org, { role: "manager" });
  hrOne = await addMember(root, org, { role: "hr", permissions: [] });
  hrTwo = await addMember(root, org, { role: "hr", permissions: [] });
  managerFirst = await publish(root, org, start);
  hrOnly = await publish(root, org, start, true);
  // Some of everything, so that a scan would have more than one document to read.
  for (let i = 0; i < 3; i += 1) {
    const other = await addReport();
    await requestOf(service, root, other, managerFirst);
    await requestOf(service, root, other, hrOnly);
  }
}, 180_000);

afterAll(async () => {
  await db?.drop();
});

describe("the request service's lookups are served by an index", () => {
  const requests = userNames.requests;
  const leave = { leaveType: "annual", dates: { start: "2027-03-10", end: "2027-03-12" } };

  it("saving, reading and listing drafts, and discarding one", async () => {
    const member = await addReport();
    const plans = await plansOf(requests, async () => {
      const first = await service.saveDraft(as(member), {
        formId: managerFirst.formId,
        formVersionId: managerFirst.versionId,
        values: leave,
        version: null,
      });
      await service.saveDraft(as(member), {
        formId: managerFirst.formId,
        formVersionId: managerFirst.versionId,
        values: leave,
        version: first.version,
      });
      await service.myDraft(as(member), managerFirst.formId);
      await service.myDrafts(as(member));
      await service.discardDraft(as(member), managerFirst.formId, first.version + 1);
    });
    expectIndexed(plans, 8);
  });

  it("a submit, and a repeat that finds the request by its key", async () => {
    const member = await addReport();
    await service.saveDraft(as(member), {
      formId: managerFirst.formId,
      formVersionId: managerFirst.versionId,
      values: leave,
      version: null,
    });
    const draft = await service.myDraft(as(member), managerFirst.formId);
    const input = { formId: managerFirst.formId, submitKey: draft!.submitKey, version: 1 };
    const plans = await plansOf(requests, async () => {
      const { requestId } = await service.submit(as(member), input, http);
      expect((await service.submit(as(member), input, http)).requestId).toBe(requestId);
    });
    expectIndexed(plans, 6);
  });

  it("deciding both steps, with the earlier decision read for the second", async () => {
    const id = await requestOf(service, root, await addReport(), managerFirst);
    const plans = await plansOf(requests, async () => {
      await service.decideManagerStep(
        as(boss),
        { ...binding(id, 1, 0, "manager"), outcome: "approved" },
        http,
      );
      await service.decideHrStep(
        as(hrOne),
        { ...binding(id, 2, 1, "hr"), outcome: "approved" },
        http,
      );
    });
    expectIndexed(plans, 8);
  });

  it("a withdraw, a skip and a close", async () => {
    const member = await addReport();
    const toWithdraw = await requestOf(service, root, member, managerFirst);
    const toClose = await requestOf(service, root, member, hrOnly);
    // An employee whose manager is cleared after the submit: their manager step waits on nobody.
    const stranded = await addReport();
    const toSkip = await requestOf(service, root, stranded, managerFirst);
    await root
      .collection(collections.people)
      .updateOne({ _id: stranded.person._id } as Document, { $set: { managerId: null } });
    const plans = await plansOf(requests, async () => {
      await service.withdraw(as(member), { requestId: toWithdraw, version: 1 }, http);
      await service.skipManagerStep(
        as(hrOne),
        { requestId: toSkip, version: 1, stepIndex: 0, stepKind: "manager" },
        reason,
      );
      await service.closeRequest(as(hrTwo), binding(toClose, 1, 0, "hr"), reason);
    });
    expectIndexed(plans, 9);
  });
});

describe("the access reads the other plan checks leave out are served by an index", () => {
  const app = userNames.app;

  it("the form link an FAQ shows", async () => {
    const caps = await capsFor(sessionFor(hrOne.authUserId));
    const plans = await plansOf(app, async () => {
      expect(await formLinkFor(caps, managerFirst.formId)).not.toBeNull();
    });
    expectIndexed(plans, 2);
  });

  it("a request opened by its manager", async () => {
    const id = await requestOf(service, root, await addReport(), managerFirst);
    const caps = await capsFor(sessionFor(boss.authUserId));
    const plans = await plansOf(app, async () => {
      expect(await openRequestAnswers(caps, id)).not.toBeNull();
    });
    expectIndexed(plans, 4);
  });
});

describe("the retention and reconcile commands", () => {
  it("read by index, each read with a time limit", async () => {
    // An ended request, and a leaver's, so that every read the retention command makes runs.
    const leaver = await addReport();
    const ended = await requestOf(service, root, leaver, hrOnly);
    await service.closeRequest(as(hrOne), binding(ended, 1, 0, "hr"), reason);
    await root.collection(collections.people).updateOne({ _id: leaver.person._id } as Document, {
      $set: { employmentStatus: "terminated", leftOn: start, anonymisedAt: start },
      $unset: { name: "", workEmail: "", authUserId: "" },
    });

    // An old event in each outbox and a place for the notifier, so the outbox reads and removals
    // run too: the dry run counts each outbox's events, the run pages through them.
    const idClass = (await root.collection("idSource").insertOne({})).insertedId
      .constructor as new () => unknown;
    const old = new Date(start.getTime() - 400 * 86_400_000);
    await root.collection(collections.requestEvents).insertOne({
      _id: new idClass(),
      requestRef: ended,
      kind: "submitted",
      at: old,
    } as Document);
    await root.collection(collections.notifierState).insertOne({
      _id: "requestEvents",
      resumeToken: null,
      startAt: start,
      passedAt: start,
      checkedAt: start,
    } as Document);

    const retention = await db.as("retention");
    // A dry run counts where a run writes, so both are profiled.
    const retained = await plansOf(userNames.retention, async () => {
      const serverTime = async () => start;
      await runRetention(retention, { apply: false, now: start, serverTime });
      await runRetention(retention, { apply: true, now: start, serverTime });
    });
    // The page of ended requests walks the id index and stops after its last match. The state
    // index would read every ended request, and sort them in memory, for each page.
    const pages = retained.filter((plan) => plan.ns === `${db.name}.${collections.requests}`);
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      expect(page.planSummary).toBe("IXSCAN { _id: 1 }");
      expect(page.hasSortStage ?? false).toBe(false);
    }
    // The one read let scan: the leavers, read once a run by the retention command alone, never on
    // a web path. No index covers anonymisedAt, and nothing anonymises anyone yet, so one would
    // hold no entries; it should come with whatever ends up anonymising leavers.
    const isLeaversRead = (plan: Document) =>
      plan.ns === `${db.name}.${collections.people}` &&
      plan.command?.filter?.anonymisedAt?.$exists === true;
    // The outbox reads walk the at index, oldest first, and stop at the cutoff; the dry run's
    // counts are answered from that index alone; the removal names the ids it read. The places
    // are read by id.
    const outboxPlans = retained.filter((plan) =>
      /\.(requestEvents|questionEvents|suggestionEvents)$/.test(String(plan.ns)),
    );
    const outboxReads = outboxPlans.filter((plan) => plan.op !== "remove");
    expect(outboxReads).toHaveLength(3 + 3 + 1);
    const counts = outboxReads.filter((plan) => plan.command?.aggregate !== undefined);
    expect(counts).toHaveLength(3);
    for (const read of outboxReads) {
      expect(read.planSummary, nameOf(read)).toBe(
        counts.includes(read) ? "COUNT_SCAN { at: 1 }" : "IXSCAN { at: 1 }",
      );
      expect(read.hasSortStage ?? false, nameOf(read)).toBe(false);
    }
    expect(outboxPlans.filter((plan) => plan.op === "remove")).toHaveLength(1);
    const leavers = retained.filter(isLeaversRead);
    expect(leavers).toHaveLength(2);
    expectTimeLimited(leavers);
    expectIndexed(
      retained.filter((plan) => !isLeaversRead(plan)),
      12 + 8,
    );
    expectTimeLimited(retained);

    const admin = await db.as("admin");
    const reconciled = await plansOf(userNames.admin, async () => {
      expect(await reconcileRequests(admin)).toEqual([]);
    });
    expectIndexed(reconciled, 3);
    expectTimeLimited(reconciled);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
