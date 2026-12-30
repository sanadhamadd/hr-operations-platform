import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { readerAudiences } from "@/lib/data/access/audiences";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { maxAskersPerEvent } from "@/lib/data/internal/migrations/0027-notifications";
import {
  canOpenFaq,
  createContentService,
  GroupAlreadyResolved,
  type ContentService,
  type FaqInput,
} from "@/lib/data/internal/privileged/content-service";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import {
  createQuestionService,
  type QuestionService,
} from "@/lib/data/internal/privileged/question-service";

import {
  addMember,
  addOrg,
  capsFor,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./access/fixtures";
import type { TestDatabase } from "./support";

// The audience rule is server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

let db: TestDatabase;
let root: Db;
let org: Org;
let content: ContentService;
let questions: QuestionService;
let otherDepartmentId: unknown;
type Member = { authUserId: string };
let employee: Member;
let colleague: Member;
let engineer: Member;
let manager: Member;
let hr: Member;
let otherHr: Member;

const as = (member: Member) => actingUser({ userId: member.authUserId });
let sequence = 0;
const words = (topic = "Can I carry leave into next year") => `${topic} ${++sequence}?`;
const faqInput = (change: Partial<FaqInput> = {}): FaqInput => ({
  question: `Group answer ${++sequence}?`,
  answer: `Group answer ${sequence}.`,
  audiences: ["all"],
  phrasings: [],
  linkedSections: [],
  ...change,
});
const requestId = () => randomUUID();
const collection = (name: string) => root.collection<Document>(name);
const groupOf = (id: string) =>
  collection(collections.questionGroups).findOne({ _id: id as never });

/** The group the members' asks in the same words make, after each asks once. */
async function groupAskedBy(members: readonly Member[], text = words()): Promise<string> {
  let groupId: string | null = null;
  for (const member of members) {
    const asked = await questions.recordAsk(as(member), { text, outcome: "not_answered" });
    groupId ??= asked.groupId;
    expect(asked.groupId).toBe(groupId);
  }
  return String(groupId);
}

/** The askers each event for the FAQ names, in order. */
async function eventsFor(faqId: string): Promise<string[][]> {
  const events = await collection(collections.questionEvents)
    .find({ $expr: { $eq: [{ $toString: "$faqRef" }, faqId] } })
    .sort({ _id: 1 })
    .toArray();
  for (const event of events) expect(event).toMatchObject({ kind: "group_answered" });
  return events.map((event) => event.askers as string[]);
}

const sortedIds = (members: readonly Member[]) => members.map((m) => m.authUserId).sort();

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const contentAdmin = await db.as("contentAdmin");
  const questionsDb = await db.as("questions");
  content = createContentService({ client: contentAdmin.client, database: db.name });
  questions = createQuestionService({ client: questionsDb.client, database: db.name });
  org = await addOrg(root);
  otherDepartmentId = org.newId();
  await collection(collections.departments).insertOne({
    _id: otherDepartmentId,
    code: "OPS",
    name: "Operations",
    parentId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    version: 1,
  } as Document);
  employee = await addMember(root, org);
  colleague = await addMember(root, org);
  engineer = await addMember(root, org, {}, { departmentId: otherDepartmentId });
  manager = await addMember(root, org, { role: "manager" }, { departmentId: otherDepartmentId });
  hr = await addMember(root, org, { role: "hr" });
  otherHr = await addMember(root, org, { role: "hr" });
}, 120_000);

afterAll(async () => {
  await db?.drop();
});

describe("answering a group with a new FAQ", () => {
  it("writes the FAQ, resolves the group, removes its key and names every asker once, in one step", async () => {
    const text = words();
    const groupId = await groupAskedBy([employee, colleague, engineer], text);
    // An asker who asks again in the same words is named once.
    await questions.recordAsk(as(employee), { text, outcome: "not_answered" });
    const id = requestId();
    const result = await content.answerGroup(
      as(hr),
      groupId,
      { faq: faqInput() },
      { requestId: id },
    );
    expect(result).toMatchObject({ version: 1, number: 1, told: 3, notTold: 0 });

    expect(await groupOf(groupId)).toMatchObject({ state: "resolved", resolvedBy: hr.authUserId });
    expect(await collection(collections.openKeys).countDocuments({ groupId })).toBe(0);
    const faq = await collection(collections.faqs).findOne({
      $expr: { $eq: [{ $toString: "$_id" }, result.faqId] },
    });
    expect(faq).toMatchObject({ status: "active", version: 1 });
    const events = await eventsFor(result.faqId);
    expect(events).toHaveLength(1);
    expect([...events[0]].sort()).toEqual(sortedIds([employee, colleague, engineer]));

    const audits = await collection(collections.auditEvents).find({ requestId: id }).toArray();
    expect(audits.map((audit) => audit.action).sort()).toEqual([
      "faq.create",
      "questions.group_answered",
    ]);
    expect(audits.find((audit) => audit.action === "questions.group_answered")).toMatchObject({
      target: { type: "question_group", id: groupId },
      actor: { authUserId: hr.authUserId },
      // A count under five is not recorded, as it is not shown.
      before: { state: "open", countBand: "under_5" },
      after: { state: "resolved", version: 1 },
    });
    // No event, audit or FAQ holds an asker's words.
    expect(JSON.stringify({ audits, events })).not.toMatch(/Can I carry leave/);
  });

  it("names only askers who can open the FAQ, and counts the rest for HR", async () => {
    const groupId = await groupAskedBy([employee, engineer, manager, otherHr]);
    // Only HR read an HR-only FAQ: the HR asker is told, the others are counted.
    const hrOnly = await content.answerGroup(
      as(hr),
      groupId,
      { faq: faqInput({ audiences: ["hr"] }) },
      { requestId: requestId() },
    );
    expect(hrOnly).toMatchObject({ told: 1, notTold: 3 });
    expect(await eventsFor(hrOnly.faqId)).toEqual([[otherHr.authUserId]]);

    const second = await groupAskedBy([employee, engineer, manager]);
    const managers = await content.answerGroup(
      as(hr),
      second,
      { faq: faqInput({ audiences: ["managers"] }) },
      { requestId: requestId() },
    );
    expect(managers).toMatchObject({ told: 1, notTold: 2 });
    expect(await eventsFor(managers.faqId)).toEqual([[manager.authUserId]]);

    const third = await groupAskedBy([employee, engineer, manager]);
    const department = await content.answerGroup(
      as(hr),
      third,
      { faq: faqInput({ audiences: [String(otherDepartmentId)] }) },
      { requestId: requestId() },
    );
    expect(department).toMatchObject({ told: 2, notTold: 1 });
    expect([...(await eventsFor(department.faqId))[0]].sort()).toEqual(
      sortedIds([engineer, manager]),
    );
  });

  it("writes no event when nobody can be told, and still resolves the group", async () => {
    const groupId = await groupAskedBy([employee, colleague]);
    const before = await collection(collections.questionEvents).countDocuments();
    const result = await content.answerGroup(
      as(hr),
      groupId,
      { faq: faqInput({ audiences: ["managers"] }) },
      { requestId: requestId() },
    );
    expect(result).toMatchObject({ told: 0, notTold: 2 });
    expect(await collection(collections.questionEvents).countDocuments()).toBe(before);
    expect(await groupOf(groupId)).toMatchObject({ state: "resolved" });
  });

  it("leaves out askers whose words have expired or whose account is disabled", async () => {
    const leaving = await addMember(root, org);
    const groupId = await groupAskedBy([employee, colleague, leaving]);
    const past = new Date(Date.now() - 1_000);
    await collection(collections.questionTexts).updateMany(
      { askedBy: colleague.authUserId },
      { $set: { expiresAt: past } },
    );
    await collection(collections.memberships).updateOne(
      { _id: leaving.authUserId as never },
      { $set: { status: "disabled" } },
    );
    const result = await content.answerGroup(
      as(hr),
      groupId,
      { faq: faqInput() },
      { requestId: requestId() },
    );
    // The expired asker isn't counted at all; the disabled one has words kept but isn't told.
    expect(result).toMatchObject({ told: 1, notTold: 1 });
    expect(await eventsFor(result.faqId)).toEqual([[employee.authUserId]]);
  });

  it("refuses anyone but an active HR member, and writes nothing", async () => {
    const groupId = await groupAskedBy([employee]);
    for (const member of [employee, manager]) {
      await expect(
        content.answerGroup(as(member), groupId, { faq: faqInput() }, { requestId: requestId() }),
      ).rejects.toMatchObject({ code: "not_authorized" });
    }
    expect(await groupOf(groupId)).toMatchObject({ state: "open" });
  });

  it("refuses a malformed or unknown group, and a bad FAQ, writing nothing", async () => {
    const faqs = await collection(collections.faqs).countDocuments();
    await expect(
      content.answerGroup(
        as(hr),
        { $ne: "" } as never,
        { faq: faqInput() },
        { requestId: requestId() },
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      content.answerGroup(as(hr), randomUUID(), { faq: faqInput() }, { requestId: requestId() }),
    ).rejects.toMatchObject({ code: "not_found" });
    const groupId = await groupAskedBy([employee]);
    await expect(
      content.answerGroup(
        as(hr),
        groupId,
        { faq: faqInput({ question: "" }) },
        { requestId: requestId() },
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      content.answerGroup(as(hr), groupId, null as never, { requestId: requestId() }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await collection(collections.faqs).countDocuments()).toBe(faqs);
    expect(await groupOf(groupId)).toMatchObject({ state: "open" });
  });
});

describe("answering a group with an existing FAQ", () => {
  it("writes the FAQ's next version at the version the editor opened", async () => {
    const created = await content.createFaq(as(hr), faqInput(), { requestId: requestId() });
    const groupId = await groupAskedBy([employee]);
    const result = await content.answerGroup(
      as(hr),
      groupId,
      {
        faqId: created.faqId,
        version: created.version,
        faq: faqInput(),
        reason: "Covers the group",
      },
      { requestId: requestId() },
    );
    expect(result).toMatchObject({ faqId: created.faqId, version: 2, number: 2, told: 1 });
    expect(await eventsFor(created.faqId)).toEqual([[employee.authUserId]]);
  });

  it("refuses when the FAQ changed since it was opened, as a conflict, leaving the group open", async () => {
    const created = await content.createFaq(as(hr), faqInput(), { requestId: requestId() });
    await content.editFaq(as(otherHr), created.faqId, created.version, faqInput(), {
      reason: "Meanwhile",
      requestId: requestId(),
    });
    const groupId = await groupAskedBy([employee]);
    const refusal = await content
      .answerGroup(
        as(hr),
        groupId,
        { faqId: created.faqId, version: created.version, faq: faqInput(), reason: "Stale" },
        { requestId: requestId() },
      )
      .catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: "conflict" });
    expect(refusal).not.toBeInstanceOf(GroupAlreadyResolved);
    expect(await groupOf(groupId)).toMatchObject({ state: "open" });
    expect(await collection(collections.openKeys).countDocuments({ groupId })).toBe(1);
    expect(await eventsFor(created.faqId)).toEqual([]);
  });
});

describe("races", () => {
  const rounds = 20;
  it("lets one of two HR members answer a group; the other is told it was already resolved", async () => {
    for (let round = 0; round < rounds; round++) {
      const groupId = await groupAskedBy([employee, colleague]);
      const faqs = await collection(collections.faqs).countDocuments();
      const results = await Promise.allSettled([
        content.answerGroup(as(hr), groupId, { faq: faqInput() }, { requestId: requestId() }),
        content.answerGroup(as(otherHr), groupId, { faq: faqInput() }, { requestId: requestId() }),
      ]);
      const won = results.filter((result) => result.status === "fulfilled");
      const lost = results.filter((result) => result.status === "rejected");
      expect(won).toHaveLength(1);
      expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(GroupAlreadyResolved);
      expect(await collection(collections.faqs).countDocuments()).toBe(faqs + 1);
      const faqId = (won[0] as PromiseFulfilledResult<{ faqId: string }>).value.faqId;
      expect(await eventsFor(faqId)).toHaveLength(1);
    }
  });

  it("lets one of an answer and a close win, through the one shared resolve", async () => {
    const closed = await groupAskedBy([employee]);
    await questions.resolveGroup(as(hr), closed, { reason: "Not for HR", requestId: requestId() });
    await expect(
      content.answerGroup(as(hr), closed, { faq: faqInput() }, { requestId: requestId() }),
    ).rejects.toBeInstanceOf(GroupAlreadyResolved);

    const answered = await groupAskedBy([employee]);
    await content.answerGroup(as(hr), answered, { faq: faqInput() }, { requestId: requestId() });
    await expect(
      questions.resolveGroup(as(hr), answered, { reason: "Late", requestId: requestId() }),
    ).rejects.toMatchObject({ code: "conflict" });

    const raced = await groupAskedBy([employee]);
    const results = await Promise.allSettled([
      content.answerGroup(as(hr), raced, { faq: faqInput() }, { requestId: requestId() }),
      questions.resolveGroup(as(otherHr), raced, { reason: "Raced", requestId: requestId() }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  });

  it("never loses an ask made while the group is answered, and never names it twice", async () => {
    for (let round = 0; round < rounds; round++) {
      const text = words("Is the office open on bank holidays");
      const groupId = await groupAskedBy([employee], text);
      const [answer, ask] = await Promise.all([
        content.answerGroup(as(hr), groupId, { faq: faqInput() }, { requestId: requestId() }),
        questions.recordAsk(as(colleague), { text, outcome: "not_answered" }),
      ]);
      const named = (await eventsFor(answer.faqId)).flat();
      expect(new Set(named).size).toBe(named.length);
      if (ask.groupId === groupId) {
        // Joined before the answer: among the askers.
        expect(named.sort()).toEqual(sortedIds([employee, colleague]));
      } else {
        // After it: in a new open group, and not told.
        expect(named).toEqual([employee.authUserId]);
        expect(await groupOf(String(ask.groupId))).toMatchObject({ state: "open", count: 1 });
      }
    }
  });
});

describe("a big group", () => {
  it("names 1,200 askers in three events within the transaction's time limit, reading in batches", async () => {
    const askers: Member[] = [];
    for (let start = 0; start < 1_200; start += 100) {
      askers.push(...(await Promise.all(Array.from({ length: 100 }, () => addMember(root, org)))));
    }
    const groupId = await groupAskedBy([askers[0]]);
    const at = new Date();
    const expiresAt = new Date(at.getTime() + 30 * 86_400_000);
    const ids = askers.slice(1).map(() => randomUUID());
    await collection(collections.questions).insertMany(
      ids.map((_id) => ({ _id, askedOn: at, outcome: "not_answered", groupId })) as Document[],
    );
    await collection(collections.questionTexts).insertMany(
      ids.map((_id, n) => ({
        _id,
        askedBy: askers[n + 1].authUserId,
        text: "A synthetic question in a big group?",
        askedOn: at,
        expiresAt,
      })) as Document[],
    );
    await collection(collections.questionGroups).updateOne(
      { _id: groupId as never },
      { $set: { count: askers.length } },
    );

    await root.command({ profile: 2 });
    const started = Date.now();
    const result = await content.answerGroup(
      as(hr),
      groupId,
      { faq: faqInput() },
      { requestId: requestId() },
    );
    const took = Date.now() - started;
    await root.command({ profile: 0 });
    expect(took).toBeLessThan(10_000);
    expect(result).toMatchObject({ told: 1_200, notTold: 0 });
    const events = await eventsFor(result.faqId);
    expect(events.map((event) => event.length)).toEqual([500, 500, 200]);
    expect(new Set(events.flat()).size).toBe(1_200);
    expect([...events.flat()].sort()).toEqual(sortedIds(askers));
    expect(maxAskersPerEvent).toBe(500);

    // Batched reads: one read of words per 500 questions, one of memberships per 500 askers.
    const profiled = (name: string) =>
      collection("system.profile").countDocuments({
        ns: `${db.name}.${name}`,
        op: "query",
        "command.filter._id.$in": { $exists: true },
      });
    expect(await profiled(collections.questionTexts)).toBe(3);
    expect(await profiled(collections.memberships)).toBe(3);
    expect(await profiled(collections.people)).toBe(3);
    const audit = await collection(collections.auditEvents).findOne({
      action: "questions.group_answered",
      "target.id": groupId,
    });
    expect(audit).toMatchObject({ before: { state: "open", count: 1_200 } });
  }, 180_000);
});

describe("what the content service reads", () => {
  const source = readFileSync(
    join(process.cwd(), "src/lib/data/internal/privileged/content-service.ts"),
    "utf8",
  );

  it("reads only the asker and the expiry of a question's words", () => {
    const uses = [...source.matchAll(/questionTexts\.(\w+)\(([\s\S]*?)\);/g)];
    expect(uses.map((use) => use[1])).toEqual(["findMany"]);
    expect(uses[0][2].replace(/\s+/g, " ")).toMatch(
      /projection: \{ _id: 0, askedBy: 1, expiresAt: 1 \}/,
    );
  });

  it("matches FAQ audiences as the readers' own audience rule does", async () => {
    const audiences = [
      ["all"],
      ["managers"],
      ["hr"],
      [String(org.departmentId)],
      [String(otherDepartmentId)],
    ];
    for (const [member, role, departmentId] of [
      [employee, "employee", org.departmentId],
      [engineer, "employee", otherDepartmentId],
      [manager, "manager", otherDepartmentId],
      [hr, "hr", org.departmentId],
    ] as const) {
      const caps = await capsFor(sessionFor(member.authUserId));
      const reads = readerAudiences(caps);
      for (const faqAudiences of audiences) {
        expect(canOpenFaq({ role, departmentId: String(departmentId) }, faqAudiences)).toBe(
          reads === null || faqAudiences.some((audience) => reads.includes(audience)),
        );
      }
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
