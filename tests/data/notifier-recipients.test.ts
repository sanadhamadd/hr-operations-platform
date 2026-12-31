import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { requestEventKinds } from "@/lib/data/internal/migrations/0023-forms-and-requests";
import { notifierOutboxes } from "@/lib/data/internal/migrations/0027-notifications";
import { suggestionEventKinds } from "@/lib/data/internal/migrations/0029-suggestions-and-access-events";
import { UnknownKindError, type WantedNotice } from "@/lib/data/internal/notifier/notifier";
import { kindsTold, noticeRules } from "@/lib/data/internal/notifier/recipients";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import { currentPeople } from "@/lib/data/internal/privileged/rules";
import {
  createRequestService,
  type DecisionBinding,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";
import { addressChange, leaveRequest } from "@/lib/forms/samples";

import { accountId, addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * Who each outbox event tells, worked out from current data as the notifier does. Requests are
 * made and decided through the real request service; the rules then run over each event it wrote.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
let service: RequestService;
let ObjectIdClass: new (hex?: string) => unknown;

type Member = { authUserId: string; person: Document };
let boss: Member;
let hrOne: Member;

const start = new Date("2027-03-01T09:00:00Z");
const http = { requestId: "req-recipients" };
const as = (member: { authUserId: string }) => actingUser({ userId: member.authUserId });

type Published = { formId: string; versionId: string };
let managerFirst: Published;
let hrOnly: Published;

async function publish(definition = leaveRequest): Promise<Published> {
  const formId = org.newId();
  const versionId = org.newId();
  await root.collection(collections.formVersions).insertOne({
    _id: versionId,
    formId,
    number: 1,
    title: definition.title,
    description: definition.description,
    audiences: ["all"],
    chain: [...definition.chain],
    fields: structuredClone(definition.fields),
    publishedAt: start,
  } as Document);
  await root.collection(collections.forms).insertOne({
    _id: formId,
    slug: `form-${String(formId)}`,
    status: "active",
    current: { versionId, number: 1 },
    createdAt: start,
    updatedAt: start,
  } as Document);
  return { formId: String(formId), versionId: String(versionId) };
}

const leave = { leaveType: "annual", dates: { start: "2027-03-10", end: "2027-03-12" } };
const address = {
  line1: "1 Example Street",
  city: "Madrid",
  postcode: "28001",
  country: "Spain",
  effectiveFrom: "2027-03-15",
  confirmed: true,
};

const addReport = (manager: Member = boss, membership: Document = {}) =>
  addMember(root, org, membership, { managerId: manager.person._id });

async function requestOf(member: Member, form: Published = managerFirst): Promise<string> {
  await service.saveDraft(as(member), {
    ...form,
    formVersionId: form.versionId,
    values: form === hrOnly ? address : leave,
    version: null,
  });
  const draft = await root
    .collection<Document>(collections.requestDrafts)
    .findOne({ ownerId: member.authUserId, formId: new ObjectIdClass(form.formId) });
  const { requestId } = await service.submit(
    as(member),
    { formId: form.formId, submitKey: String(draft!.submitKey), version: Number(draft!.version) },
    http,
  );
  return requestId;
}

const managerStep = (requestId: string, outcome: DecisionBinding["outcome"] = "approved") => ({
  requestId,
  version: 1,
  stepIndex: 0,
  stepKind: "manager" as const,
  outcome,
});
const hrStep = (requestId: string, outcome: DecisionBinding["outcome"] = "approved") => ({
  requestId,
  version: 2,
  stepIndex: 1,
  stepKind: "hr" as const,
  outcome,
});

/** The request's events, oldest first. */
const eventsOf = (requestId: string) =>
  root
    .collection<Document>(collections.requestEvents)
    .find({ requestRef: requestId })
    .sort({ _id: 1 })
    .toArray();

/** Who each of the request's events tells now, as [event kind, [recipient, notice kind][]]. */
async function toldBy(requestId: string) {
  const told: [string, [string, string][]][] = [];
  for (const event of await eventsOf(requestId)) {
    const wanted = await noticeRules.requestEvents(event, root);
    told.push([String(event.kind), wanted.map((one) => [one.recipientId, one.kind])]);
  }
  return told;
}

/** A synthetic step_decided event on a real request, for the outcomes no flow here writes. */
const stepDecided = (requestId: string, extra: Document): Document => ({
  _id: new ObjectIdClass(),
  requestRef: requestId,
  kind: "step_decided",
  stepKind: "manager",
  at: start,
  ...extra,
});

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const requestsDb = await db.as("requests");
  org = await addOrg(root);
  ObjectIdClass = (org.newId() as object).constructor as new (hex?: string) => unknown;
  boss = await addMember(root, org, { role: "manager" });
  hrOne = await addMember(root, org, { role: "hr", permissions: [] });
  service = createRequestService({
    client: requestsDb.client,
    database: db.name,
    now: () => start,
  });
  managerFirst = await publish();
  hrOnly = await publish(addressChange);
}, 180_000);

afterAll(async () => {
  await db?.drop();
});

describe("every kind", () => {
  it("has a rule or a stated nobody, in every outbox", () => {
    expect(Object.keys(kindsTold.requestEvents).sort()).toEqual([...requestEventKinds].sort());
    expect(Object.keys(kindsTold.questionEvents)).toEqual(["group_answered"]);
    expect(Object.keys(kindsTold.suggestionEvents).sort()).toEqual(
      [...suggestionEventKinds].sort(),
    );
    expect(kindsTold.requestEvents.withdrawn).toBe("nobody");
  });

  it("covers every outbox, so the command starts", () => {
    expect(Object.keys(noticeRules).sort()).toEqual([...notifierOutboxes].sort());
  });

  it("reads only what it decides on, from the collections its login may read", () => {
    const folder = join(process.cwd(), "src/lib/data/internal/notifier");
    const source = readdirSync(folder)
      .filter((name) => name.endsWith(".ts"))
      .map((name) => readFileSync(join(folder, name), "utf8"))
      .join("\n");
    // Named collections: the place, notices and the removal record; requests, people, memberships.
    expect(new Set(source.match(/collections\.\w+/g))).toEqual(
      new Set(
        [
          "notifierState",
          "notifications",
          "retentionState",
          "requests",
          "people",
          "memberships",
        ].map((name) => `collections.${name}`),
      ),
    );
    // Every read names its fields, each held to its own collection's: people, the manager link and
    // the status (current people are filtered on employmentStatus and anonymisedAt, which the
    // filter alone reads); memberships, the person or the account; requests, the place and chain;
    // an outbox, whether it holds anything. A projection counts for the collection its read is on,
    // named directly or through a variable bound to it.
    const bound = new Map(
      [...source.matchAll(/const (\w+) = \w+\.collection<\w+>\(collections\.(\w+)\)/g)].map(
        ([, name, collection]) => [name!, collection!],
      ),
    );
    const read = new RegExp(
      `collections\\.(\\w+)|\\.collection\\((outbox)\\)|\\b(${[...bound.keys()].join("|") || "$^"})\\.find|projection: \\{([^}]*)\\}`,
      "g",
    );
    const fieldsOn: Record<string, Set<string>> = {};
    let on = "";
    for (const [, named, outbox, variable, fields] of source.matchAll(read)) {
      if (fields === undefined) {
        on = named ?? outbox ?? bound.get(variable!)!;
        continue;
      }
      for (const field of fields.split(",").map((one) => one.split(":")[0]!.trim())) {
        if (field) (fieldsOn[on] ??= new Set()).add(field);
      }
    }
    expect(fieldsOn).toEqual({
      people: new Set(["managerId", "employmentStatus"]),
      memberships: new Set(["personId", "_id"]),
      requests: new Set(["chain", "state", "currentKind", "requesterId", "requesterPersonId"]),
      outbox: new Set(["_id"]),
    });
    expect(currentPeople).toEqual({
      employmentStatus: { $ne: "terminated" },
      anonymisedAt: { $exists: false },
    });
  });

  it("names its fields in every read, as a literal, apart from its own documents and the events", () => {
    const folder = join(process.cwd(), "src/lib/data/internal/notifier");
    // The reads that take whole documents: the notifier's own place and dead letters, the removal
    // mark, and the outbox events it hands to the rules. None reads a person, an account or a
    // request; any other read must name its fields in place, so none can be widened through a
    // variable or a spread.
    const wholeDocuments = [
      /\bstate\.findOne\($/,
      /\bstate\s*\.find\($/,
      /collection<Document>\(collections\.retentionState\)\s*\.findOne\($/,
      /collection\(outbox\)\.findOne\($/,
      /collection\(outbox\)\.find\($/,
    ];
    const literal = /projection: \{[^{}.]*\}|\$project: \{[^{}.]*\}/;
    const unnamed: string[] = [];
    const whole = new Set<number>();
    let reads = 0;
    for (const name of readdirSync(folder).filter((one) => one.endsWith(".ts"))) {
      const source = readFileSync(join(folder, name), "utf8");
      for (const match of source.matchAll(/\.(find|findOne|aggregate)\(/g)) {
        const at = match.index! + match[0].length;
        // An array's find takes a callback; it reads nothing.
        if (/^\s*\(?\w*\)?\s*=>|^\s*\(\w+\)\s*=>/.test(source.slice(at, at + 40))) continue;
        let depth = 1;
        let end = at;
        while (depth > 0 && end < source.length) {
          const char = source[end++];
          if (char === "(") depth += 1;
          if (char === ")") depth -= 1;
        }
        reads += 1;
        if (literal.test(source.slice(at, end))) continue;
        const before = source.slice(Math.max(0, match.index! - 80), at);
        const index = wholeDocuments.findIndex((pattern) => pattern.test(before));
        if (index < 0) unnamed.push(`${name}: ${source.slice(match.index!, end).slice(0, 80)}`);
        else whole.add(index);
      }
    }
    expect(reads).toBeGreaterThan(wholeDocuments.length);
    expect(unnamed).toEqual([]);
    // Each allowed whole-document read is still there, so the list can't hide a new one.
    expect(whole.size).toBe(wholeDocuments.length);
  });

  it("refuses a kind it doesn't know, in every outbox", async () => {
    const odd = { _id: new ObjectIdClass(), kind: "constructor", at: start };
    for (const rule of Object.values(noticeRules)) {
      await expect(rule({ ...odd, askers: [] }, root)).rejects.toBeInstanceOf(UnknownKindError);
    }
  });
});

describe("requests", () => {
  it("tells the manager of a submit, then the requester of each step and the end", async () => {
    const employee = await addReport();
    const id = await requestOf(employee);
    await service.decideManagerStep(as(boss), managerStep(id), { requestId: "r1" });
    await service.decideHrStep(as(hrOne), hrStep(id), { requestId: "r2" });
    expect(await toldBy(id)).toEqual([
      ["submitted", []], // processed now, the request no longer waits for the manager
      ["step_decided", [[employee.authUserId, "request.moved_to_hr"]]],
      ["step_decided", []], // the HR step: its end tells them
      ["approved", [[employee.authUserId, "request.approved"]]],
    ]);
  });

  it("tells the manager while the request waits for them", async () => {
    const employee = await addReport();
    const id = await requestOf(employee);
    const [submitted] = await eventsOf(id);
    const wanted = await noticeRules.requestEvents(submitted!, root);
    expect(wanted).toEqual<WantedNotice[]>([
      {
        recipientId: boss.authUserId,
        kind: "request.waiting",
        ref: { type: "request", id },
        key: String(submitted!._id),
      },
    ]);
  });

  it("tells the manager nothing of a submit processed after HR skipped or closed the request", async () => {
    const employee = await addReport();
    const closed = await requestOf(employee);
    await service.closeRequest(
      as(hrOne),
      { requestId: closed, version: 1, stepIndex: 0, stepKind: "manager" },
      { reason: "Raised by mistake.", requestId: "r7" },
    );
    expect((await toldBy(closed))[0]).toEqual(["submitted", []]);

    // A skip needs the manager gone when HR skips; they are back before the submit is processed,
    // so only the request's place keeps them from being told.
    const skipped = await requestOf(employee);
    const people = root.collection<Document>(collections.people);
    await people.updateOne(
      { _id: boss.person._id },
      { $set: { employmentStatus: "terminated", leftOn: new Date("2027-02-28") } },
    );
    await service.skipManagerStep(
      as(hrOne),
      { requestId: skipped, version: 1, stepIndex: 0, stepKind: "manager" },
      { reason: "No manager to approve.", requestId: "r8" },
    );
    await people.updateOne(
      { _id: boss.person._id },
      { $set: { employmentStatus: "active" }, $unset: { leftOn: "" } },
    );
    expect(await toldBy(skipped)).toEqual([
      ["submitted", []],
      ["step_decided", [[employee.authUserId, "request.moved_to_hr"]]],
    ]);
  });

  it("tells nobody of a rejection's step, only of the rejection, and nobody of a withdrawal", async () => {
    const employee = await addReport();
    const rejected = await requestOf(employee);
    await service.decideManagerStep(as(boss), managerStep(rejected, "rejected"), {
      note: "Too many people away that week.",
      requestId: "r3",
    });
    expect((await toldBy(rejected)).slice(1)).toEqual([
      ["step_decided", []],
      ["rejected", [[employee.authUserId, "request.rejected"]]],
    ]);
    const withdrawn = await requestOf(employee);
    await service.withdraw(as(employee), { requestId: withdrawn, version: 1 }, http);
    expect((await toldBy(withdrawn)).slice(1)).toEqual([["withdrawn", []]]);
  });

  it("tells nobody of an HR-only submit, and the requester when HR closes it", async () => {
    const employee = await addReport();
    const id = await requestOf(employee, hrOnly);
    await service.closeRequest(
      as(hrOne),
      { requestId: id, version: 1, stepIndex: 0, stepKind: "hr" },
      { reason: "Handled by phone.", requestId: "r4" },
    );
    expect(await toldBy(id)).toEqual([
      ["submitted", []],
      ["closed", [[employee.authUserId, "request.closed"]]],
    ]);
  });

  it("says moved to HR for a skip by HR, never for a skip at submit or an event without an outcome", async () => {
    const employee = await addReport();
    const id = await requestOf(employee);
    const told = async (extra: Document) =>
      (await noticeRules.requestEvents(stepDecided(id, extra), root)).map((one) => one.kind);
    expect(await told({ outcome: "skipped" })).toEqual(["request.moved_to_hr"]);
    expect(await told({ outcome: "approved" })).toEqual(["request.moved_to_hr"]);
    expect(await told({ outcome: "auto_skipped" })).toEqual([]);
    expect(await told({ outcome: "rejected" })).toEqual([]);
    expect(await told({})).toEqual([]);
    expect(await told({ stepKind: "hr", outcome: "approved" })).toEqual([]);
  });

  it("tells the manager at processing time: a reassigned one, nobody when they left or lost the role", async () => {
    const otherBoss = await addMember(root, org, { role: "manager" });
    const employee = await addReport();
    const id = await requestOf(employee);
    const [submitted] = await eventsOf(id);
    const recipients = async () =>
      (await noticeRules.requestEvents(submitted!, root)).map((one) => one.recipientId);
    const people = root.collection<Document>(collections.people);
    await people.updateOne(
      { _id: employee.person._id },
      { $set: { managerId: otherBoss.person._id } },
    );
    expect(await recipients()).toEqual([otherBoss.authUserId]);
    await people.updateOne(
      { _id: otherBoss.person._id },
      { $set: { employmentStatus: "terminated", leftOn: new Date("2027-02-28") } },
    );
    expect(await recipients()).toEqual([]);
    await people.updateOne({ _id: employee.person._id }, { $set: { managerId: boss.person._id } });
    await root
      .collection<Document>(collections.memberships)
      .updateOne({ _id: boss.authUserId as never }, { $set: { role: "employee" } });
    expect(await recipients()).toEqual([]);
    await root
      .collection<Document>(collections.memberships)
      .updateOne({ _id: boss.authUserId as never }, { $set: { role: "manager" } });
  });

  it("tells a disabled requester nothing, nor a rehired person's earlier account", async () => {
    const employee = await addReport();
    const id = await requestOf(employee);
    const ended = stepDecided(id, { kind: "approved", stepKind: undefined });
    const memberships = root.collection<Document>(collections.memberships);
    await memberships.updateOne(
      { _id: employee.authUserId as never },
      { $set: { status: "disabled" } },
    );
    expect(await noticeRules.requestEvents(ended, root)).toEqual([]);
    // Rehired under a new account, which replaces the earlier one (one membership per person);
    // the request still names the earlier account.
    const earlier = await memberships.findOne({ _id: employee.authUserId as never });
    await memberships.deleteOne({ _id: employee.authUserId as never });
    await memberships.insertOne({ ...earlier!, _id: accountId() as never, status: "active" });
    expect(await noticeRules.requestEvents(ended, root)).toEqual([]);
  });

  it("tells HR staff as employees and as managers", async () => {
    const hrManager = await addMember(root, org, { role: "hr", permissions: [] });
    const hrEmployee = await addReport(hrManager, { role: "hr", permissions: [] });
    const id = await requestOf(hrEmployee);
    const [submitted] = await eventsOf(id);
    expect(
      (await noticeRules.requestEvents(submitted!, root)).map((one) => one.recipientId),
    ).toEqual([hrManager.authUserId]);
    // An HR member deciding as the manager has had a recent code checked by the access layer.
    await service.decideManagerStep(as(hrManager), managerStep(id), {
      requestId: "r5",
      freshCodeChecked: true,
    });
    expect((await toldBy(id))[1]).toEqual([
      "step_decided",
      [[hrEmployee.authUserId, "request.moved_to_hr"]],
    ]);
  });

  it("has nothing to tell of a decision that rolled back", async () => {
    const employee = await addReport();
    const id = await requestOf(employee);
    const failing = createRequestService({
      client: (await db.as("requests")).client,
      database: db.name,
      now: () => start,
      afterDecisionInserted: async () => {
        throw new Error("abort after the decision");
      },
    });
    await expect(
      failing.decideManagerStep(as(boss), managerStep(id), { requestId: "r6" }),
    ).rejects.toThrow("abort after the decision");
    expect((await eventsOf(id)).map((event) => event.kind)).toEqual(["submitted"]);
  });
});

describe("answered questions", () => {
  const answered = (faqRef: unknown, askers: string[]): Document => ({
    _id: new ObjectIdClass(),
    kind: "group_answered",
    faqRef,
    askers,
    at: start,
  });

  it("tells each active asker, keyed by the FAQ, so two groups of one FAQ tell a person once", async () => {
    const [one, two, gone] = [
      await addReport(),
      await addReport(),
      await addReport(boss, { status: "disabled" }),
    ];
    const faqRef = new ObjectIdClass();
    const first = await noticeRules.questionEvents(
      answered(faqRef, [one.authUserId, gone.authUserId]),
      root,
    );
    const second = await noticeRules.questionEvents(
      answered(faqRef, [one.authUserId, two.authUserId]),
      root,
    );
    expect(first.map((notice) => notice.recipientId)).toEqual([one.authUserId]);
    expect(second.map((notice) => notice.recipientId)).toEqual([one.authUserId, two.authUserId]);
    // The same key for the same person: the second notice is the first one's id, so it's refused.
    expect(second[0]).toEqual(first[0]);
    expect(first[0]).toMatchObject({ kind: "question.answered", ref: { type: "faq", id: faqRef } });
  });
});

describe("decided suggestions", () => {
  it("tells the suggester named on the event, while their account is active", async () => {
    const suggester = await addReport();
    const event = (kind: string, suggesterId = suggester.authUserId): Document => ({
      _id: new ObjectIdClass(),
      suggestionRef: "00000000-0000-4000-8000-00000000abcd",
      suggesterId,
      kind,
      at: start,
    });
    const approved = event("approved");
    expect(await noticeRules.suggestionEvents(approved, root)).toEqual<WantedNotice[]>([
      {
        recipientId: suggester.authUserId,
        kind: "suggestion.approved",
        ref: { type: "suggestion", id: "00000000-0000-4000-8000-00000000abcd" },
        key: String(approved._id),
      },
    ]);
    expect(
      (await noticeRules.suggestionEvents(event("rejected"), root)).map((one) => one.kind),
    ).toEqual(["suggestion.rejected"]);
    expect(await noticeRules.suggestionEvents(event("approved", accountId()), root)).toEqual([]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
