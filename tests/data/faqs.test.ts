import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as reads from "@/lib/data/access/faqs";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  createContentService,
  type ContentService,
  type FaqInput,
} from "@/lib/data/internal/privileged/content-service";
import { getDatabase } from "@/lib/data/internal/client";
import { actingUser } from "@/lib/data/internal/privileged/people-service";

import {
  addMember,
  addOrg,
  capsFor,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./access/fixtures";
import { unauthorized, validationFailed, type TestDatabase, type TestUser } from "./support";

// The people service and the reads are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

let db: TestDatabase;
let root: Db;
let org: Org;
let service: ContentService;
let otherDepartmentId: string;
let writer: ReturnType<typeof actingUser>;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const contentAdmin = await db.as("contentAdmin");
  service = createContentService({ client: contentAdmin.client, database: db.name });
  org = await addOrg(root);
  const engineering = await root.collection(collections.departments).findOne({ code: "ENG" });
  otherDepartmentId = String(engineering?._id);
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  writer = actingUser({ userId: hr.authUserId });
});

afterAll(async () => {
  await db?.drop();
});

let sequence = 0;
const requestId = () => `req-faq-${++sequence}`;
/** An ObjectId from its hex string, made with the driver's own class (the fixtures' ids). */
const oid = (id: string) => {
  const ObjectIdClass = (org.newId() as object).constructor as new (hex: string) => unknown;
  return new ObjectIdClass(id) as never;
};

const input = (change: Partial<FaqInput> = {}): FaqInput => ({
  question: `How do I book leave (${++sequence})?`,
  answer: "Ask your manager two weeks ahead.",
  audiences: ["all"],
  phrasings: ["Where do I request time off?"],
  linkedSections: [],
  ...change,
});

const faqOf = (id: string) => root.collection(collections.faqs).findOne({ _id: oid(id) });
const versionsOf = (id: string) =>
  root
    .collection(collections.faqVersions)
    .find({ faqId: oid(id) }, { sort: { number: 1 } })
    .toArray();
const auditOf = (id: string) =>
  root
    .collection(collections.auditEvents)
    .find({ "target.id": oid(id) }, { sort: { _id: 1 } })
    .toArray();
const eventsOf = (id: string) =>
  root
    .collection(collections.contentEvents)
    .find({ sourceId: oid(id) }, { sort: { _id: 1 } })
    .toArray();

/** A published policy with two sections, as the content service writes it. */
async function publishedPolicy() {
  const { policyId } = await service.createPolicy(writer, {
    slug: `faq-policy-${++sequence}`,
    title: "Leave",
  });
  const { sectionIds } = await service.saveDraft(writer, policyId, 1, {
    title: "Leave",
    sections: [
      { heading: "Booking", body: "Two weeks ahead." },
      { heading: "Carry-over", body: "Five days." },
    ],
  });
  await service.publish(writer, policyId, 2, "First issue");
  return { policyId, sectionIds, version: 3 };
}

describe("creating, editing and restoring an FAQ", () => {
  it("creates an active FAQ with version 1, audited with the request id and in the outbox", async () => {
    const id = requestId();
    const { faqId, version, number } = await service.createFaq(writer, input(), { requestId: id });
    expect({ version, number }).toEqual({ version: 1, number: 1 });
    const faq = await faqOf(faqId);
    expect(faq).toMatchObject({
      status: "active",
      audiences: ["all"],
      phrasings: [{ text: "Where do I request time off?", addedBy: writer.authUserId }],
      createdBy: writer.authUserId,
      version: 1,
    });
    const [first] = await versionsOf(faqId);
    expect(first).toMatchObject({
      number: 1,
      kind: "create",
      reason: "Created",
      changedBy: writer.authUserId,
    });
    expect(faq?.current).toEqual({ versionId: first._id, number: 1 });
    expect(await auditOf(faqId)).toEqual([
      expect.objectContaining({
        action: "faq.create",
        target: { type: "faq", id: oid(faqId) },
        requestId: id,
        actor: expect.objectContaining({ kind: "person", authUserId: writer.authUserId }),
      }),
    ]);
    expect(await eventsOf(faqId)).toEqual([
      expect.objectContaining({ kind: "faq.created", versionId: first._id }),
    ]);
  });

  it("edits as a new version, keeping who added each phrasing it keeps", async () => {
    const { faqId } = await service.createFaq(writer, input(), { requestId: requestId() });
    const before = (await faqOf(faqId))?.phrasings[0];
    const editor = actingUser({
      userId: (await addMember(root, org, { role: "hr", permissions: [] })).authUserId,
    });
    const id = requestId();
    const result = await service.editFaq(
      editor,
      faqId,
      1,
      input({
        question: "How do I book annual leave?",
        phrasings: ["  where do I REQUEST time   off? ", "Can I take a day off?"],
      }),
      { reason: "Clearer question", requestId: id },
    );
    expect(result).toEqual({ version: 2, number: 2 });
    const faq = await faqOf(faqId);
    expect(faq?.question).toBe("How do I book annual leave?");
    expect(faq?.phrasings[0]).toMatchObject({ addedBy: before.addedBy, addedAt: before.addedAt });
    expect(faq?.phrasings[1]).toMatchObject({ addedBy: editor.authUserId });
    const versions = await versionsOf(faqId);
    expect(versions.map((version) => [version.number, version.kind, version.reason])).toEqual([
      [1, "create", "Created"],
      [2, "edit", "Clearer question"],
    ]);
    expect(versions[1].changedBy).toBe(editor.authUserId);
    const audit = (await auditOf(faqId)).at(-1);
    expect(audit).toMatchObject({
      action: "faq.edit",
      requestId: id,
      before: { version: 1, number: 1 },
      after: { version: 2, number: 2, changed: ["question", "phrasings"] },
    });
  });

  it("restores as version N+1 equal to the chosen snapshot, never changing history", async () => {
    const { faqId } = await service.createFaq(writer, input({ answer: "First answer." }), {
      requestId: requestId(),
    });
    await service.editFaq(writer, faqId, 1, input({ answer: "Second answer." }), {
      reason: "Update",
      requestId: requestId(),
    });
    const historyBefore = await versionsOf(faqId);
    const restorer = actingUser({
      userId: (await addMember(root, org, { role: "hr", permissions: [] })).authUserId,
    });
    const result = await service.restoreFaq(restorer, faqId, 2, 1, {
      reason: "The second answer was wrong",
      requestId: requestId(),
    });
    expect(result).toEqual({ version: 3, number: 3 });
    const history = await versionsOf(faqId);
    expect(history.slice(0, 2)).toEqual(historyBefore);
    expect(history[2]).toMatchObject({
      number: 3,
      kind: "restore",
      changedBy: restorer.authUserId,
      snapshot: historyBefore[0].snapshot,
    });
    const faq = await faqOf(faqId);
    expect(faq).toMatchObject({ answer: "First answer.", current: { number: 3 }, version: 3 });
    expect((await auditOf(faqId)).at(-1)).toMatchObject({
      action: "faq.restore",
      after: { version: 3, number: 3, restoredFrom: 1 },
    });
    expect((await eventsOf(faqId)).map((event) => event.kind)).toEqual([
      "faq.created",
      "faq.edited",
      "faq.restored",
    ]);
  });

  it("refuses to restore a version the FAQ does not have", async () => {
    const { faqId } = await service.createFaq(writer, input(), { requestId: requestId() });
    await expect(
      service.restoreFaq(writer, faqId, 1, 7, { reason: "Back", requestId: requestId() }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses a stale version, and lets one of two concurrent edits through", async () => {
    const { faqId } = await service.createFaq(writer, input(), { requestId: requestId() });
    const results = await Promise.allSettled([
      service.editFaq(writer, faqId, 1, input({ answer: "A." }), {
        reason: "A",
        requestId: requestId(),
      }),
      service.editFaq(writer, faqId, 1, input({ answer: "B." }), {
        reason: "B",
        requestId: requestId(),
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    const versions = await versionsOf(faqId);
    expect(versions).toHaveLength(2);
    // No lost update: the FAQ holds exactly what its newest version says.
    expect((await faqOf(faqId))?.answer).toBe(versions[1].snapshot.answer);
    await expect(
      service.editFaq(writer, faqId, 1, input(), { reason: "Late", requestId: requestId() }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("refuses to edit or restore a merged FAQ", async () => {
    const { faqId: target } = await service.createFaq(writer, input(), { requestId: requestId() });
    const { faqId } = await service.createFaq(writer, input(), { requestId: requestId() });
    await root
      .collection(collections.faqs)
      .updateOne({ _id: oid(faqId) }, { $set: { status: "merged", mergedInto: oid(target) } });
    await expect(
      service.editFaq(writer, faqId, 1, input(), { reason: "Edit", requestId: requestId() }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      service.restoreFaq(writer, faqId, 1, 1, { reason: "Back", requestId: requestId() }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses a change without a request id or a reason", async () => {
    await expect(service.createFaq(writer, input(), { requestId: "" })).rejects.toMatchObject({
      code: "invalid_input",
    });
    const { faqId } = await service.createFaq(writer, input(), { requestId: requestId() });
    await expect(
      service.editFaq(writer, faqId, 1, input(), { reason: " ", requestId: requestId() }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses a member who is not HR, and writes nothing", async () => {
    const employee = await addMember(root, org);
    const question = "A question no one may ask?";
    await expect(
      service.createFaq(actingUser({ userId: employee.authUserId }), input({ question }), {
        requestId: requestId(),
      }),
    ).rejects.toMatchObject({ code: "not_authorized" });
    expect(await root.collection(collections.faqs).findOne({ question })).toBeNull();
  });
});

describe("an FAQ's content", () => {
  it.each([
    [
      "a phrasing repeated in other case and spacing",
      { phrasings: ["Time off?", "  TIME   off? "] },
    ],
    ["a phrasing equal to the question", { question: "Time off?", phrasings: ["time off?"] }],
    ["more than 50 phrasings", { phrasings: Array.from({ length: 51 }, (_, i) => `Phrase ${i}?`) }],
    ["an unknown audience", { audiences: ["everyone"] }],
    ["no audience", { audiences: [] }],
    ["a department that does not exist", { audiences: ["0123456789abcdef01234567"] }],
    ["a long answer", { answer: "x".repeat(5_001) }],
    ["a malformed linked section", { linkedSections: [{ policyId: "x", sectionId: "y" }] }],
  ])("is refused with %s", async (_, change) => {
    await expect(
      service.createFaq(writer, input(change as Partial<FaqInput>), { requestId: requestId() }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("deduplicates audiences and accepts a department that exists", async () => {
    const { faqId } = await service.createFaq(
      writer,
      input({ audiences: ["managers", otherDepartmentId, "managers"] }),
      { requestId: requestId() },
    );
    expect((await faqOf(faqId))?.audiences).toEqual(["managers", otherDepartmentId]);
  });

  it("links only sections in the policy's current published version", async () => {
    const policy = await publishedPolicy();
    const [booking, carryOver] = policy.sectionIds;
    const link = (sectionId: string, policyId = policy.policyId) => ({
      linkedSections: [{ policyId, sectionId }],
    });
    const { faqId } = await service.createFaq(writer, input(link(carryOver)), {
      requestId: requestId(),
    });
    expect((await faqOf(faqId))?.linkedSections).toEqual([
      { policyId: oid(policy.policyId), sectionId: carryOver },
    ]);

    // A section that exists only in the draft is not published yet.
    const { sectionIds: drafted } = await service.saveDraft(writer, policy.policyId, 3, {
      title: "Leave",
      sections: [
        { sectionId: booking, heading: "Booking", body: "Two weeks ahead." },
        { heading: "Sick leave", body: "Tell your manager." },
      ],
    });
    const sickLeave = drafted[1];
    await expect(
      service.createFaq(writer, input(link(sickLeave)), { requestId: requestId() }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // An unpublished policy has no sections to link.
    const { policyId: unpublished } = await service.createPolicy(writer, {
      slug: `faq-unpublished-${++sequence}`,
      title: "Draft",
    });
    await expect(
      service.createFaq(writer, input(link("0123456789abcdef", unpublished)), {
        requestId: requestId(),
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    // Unlink, then publish the version without carry-over: sick leave is linkable, carry-over is
    // gone, and restoring the version that linked it is refused.
    await service.editFaq(writer, faqId, 1, input(), { reason: "Unlink", requestId: requestId() });
    await service.publish(writer, policy.policyId, 4, "Carry-over removed, sick leave added");
    await expect(
      service.createFaq(writer, input(link(sickLeave)), { requestId: requestId() }),
    ).resolves.toMatchObject({ version: 1 });
    await expect(
      service.createFaq(writer, input(link(carryOver)), { requestId: requestId() }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      service.restoreFaq(writer, faqId, 2, 1, { reason: "Relink", requestId: requestId() }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await versionsOf(faqId)).toHaveLength(2);
  });
});

describe("FAQ history", () => {
  // The app user's password was replaced for the reads, so it connects as the application does.
  const users: Exclude<TestUser, "root">[] = [
    "contentAdmin",
    "app",
    "peopleAdmin",
    "provisioner",
    "admin",
  ];
  const connect = async (user: Exclude<TestUser, "root">) =>
    user === "app" ? getDatabase() : db.connect(user);

  it.each(users)("cannot be changed or removed by %s", async (user) => {
    const { faqId } = await service.createFaq(writer, input(), { requestId: requestId() });
    const versions = (await connect(user)).collection(collections.faqVersions);
    await expect(
      versions.updateOne({ faqId: oid(faqId) }, { $set: { reason: "Rewritten" } }),
    ).rejects.toMatchObject(unauthorized);
    await expect(versions.deleteOne({ faqId: oid(faqId) })).rejects.toMatchObject(unauthorized);
    await expect(
      versions.replaceOne({ faqId: oid(faqId) }, { faqId: oid(faqId) }),
    ).rejects.toMatchObject(unauthorized);
  });

  it("refuses a version without its reason, or of an unknown kind", async () => {
    const version = {
      faqId: org.newId(),
      number: 1,
      snapshot: {
        question: "Q?",
        answer: "A.",
        audiences: ["all"],
        phrasings: [],
        linkedSections: [],
      },
      changedBy: writer.authUserId,
      kind: "create",
      at: new Date(),
    };
    await expect(
      root.collection<Document>(collections.faqVersions).insertOne({ ...version }),
    ).rejects.toMatchObject(validationFailed);
    await expect(
      root
        .collection<Document>(collections.faqVersions)
        .insertOne({ ...version, reason: "x", kind: "rewrite" }),
    ).rejects.toMatchObject(validationFailed);
  });

  it("refuses a merged FAQ without the FAQ it was merged into", async () => {
    const { faqId } = await service.createFaq(writer, input(), { requestId: requestId() });
    await expect(
      root
        .collection(collections.faqs)
        .updateOne({ _id: oid(faqId) }, { $set: { status: "merged" } }),
    ).rejects.toMatchObject(validationFailed);
  });
});

describe("reading FAQs by audience", () => {
  const ids: Record<string, string> = {};
  const viewers: Record<string, Awaited<ReturnType<typeof capsFor>>> = {};

  beforeAll(async () => {
    const payroll = String(org.departmentId);
    for (const [name, audiences] of Object.entries({
      all: ["all"],
      managers: ["managers"],
      hr: ["hr"],
      payroll: [payroll],
      engineering: [otherDepartmentId],
    })) {
      ({ faqId: ids[name] } = await service.createFaq(
        writer,
        input({ question: `Audience ${name} (${++sequence})?`, audiences }),
        { requestId: requestId() },
      ));
    }
    const kinds = {
      payrollEmployee: [{}, {}],
      engineeringManager: [{ role: "manager" }, { departmentId: oid(otherDepartmentId) }],
      hr: [{ role: "hr", permissions: [] }, {}],
    } as const;
    for (const [name, [membership, person]] of Object.entries(kinds)) {
      const member = await addMember(root, org, { ...membership }, { ...person });
      viewers[name] = await capsFor(sessionFor(member.authUserId));
    }
  });

  const visible = async (viewer: string) => {
    const listed = (await reads.listFaqs(viewers[viewer])).map((faq) => faq.id);
    return Object.entries(ids)
      .filter(([, id]) => listed.includes(id))
      .map(([name]) => name)
      .sort();
  };

  it("shows each member exactly the FAQs for their role and department", async () => {
    expect(await visible("payrollEmployee")).toEqual(["all", "payroll"]);
    expect(await visible("engineeringManager")).toEqual(["all", "engineering", "managers"]);
    expect(await visible("hr")).toEqual(["all", "engineering", "hr", "managers", "payroll"]);
  });

  it("never gives an FAQ for HR to an employee or a manager, even by its id", async () => {
    expect(await reads.getFaq(viewers.payrollEmployee, ids.hr)).toBeNull();
    expect(await reads.getFaq(viewers.engineeringManager, ids.hr)).toBeNull();
    expect(await reads.getFaq(viewers.hr, ids.hr)).toMatchObject({ id: ids.hr });
    expect(await reads.getFaq(viewers.payrollEmployee, ids.engineering)).toBeNull();
  });

  it("refuses the editor view and the history to a member who is not HR", async () => {
    await expect(reads.getFaqForEdit(viewers.payrollEmployee, ids.all)).rejects.toThrow(/Only HR/);
    await expect(reads.listFaqVersions(viewers.engineeringManager, ids.all)).rejects.toThrow(
      /Only HR/,
    );
    expect(await reads.getFaqForEdit(viewers.hr, ids.all)).toMatchObject({
      status: "active",
      number: 1,
      version: 1,
    });
    expect(await reads.listFaqVersions(viewers.hr, ids.all)).toEqual([
      expect.objectContaining({ number: 1, kind: "create" }),
    ]);
  });

  it("lists an FAQ under review, and follows a merged one a single hop", async () => {
    const { faqId: reviewed } = await service.createFaq(writer, input(), {
      requestId: requestId(),
    });
    const { faqId: merged } = await service.createFaq(writer, input(), { requestId: requestId() });
    const { faqId: mergedIntoHr } = await service.createFaq(writer, input(), {
      requestId: requestId(),
    });
    const { faqId: twoHops } = await service.createFaq(writer, input(), { requestId: requestId() });
    const faqsCollection = root.collection(collections.faqs);
    await faqsCollection.updateOne({ _id: oid(reviewed) }, { $set: { status: "needs_review" } });
    await faqsCollection.updateOne(
      { _id: oid(merged) },
      { $set: { status: "merged", mergedInto: oid(ids.all) } },
    );
    await faqsCollection.updateOne(
      { _id: oid(mergedIntoHr) },
      { $set: { status: "merged", mergedInto: oid(ids.hr) } },
    );
    await faqsCollection.updateOne(
      { _id: oid(twoHops) },
      { $set: { status: "merged", mergedInto: oid(merged) } },
    );

    const listed = (await reads.listFaqs(viewers.payrollEmployee)).map((faq) => faq.id);
    expect(listed).toContain(reviewed);
    expect(listed).not.toContain(merged);
    expect(await reads.getFaq(viewers.payrollEmployee, merged)).toMatchObject({
      id: ids.all,
      redirectedFrom: merged,
    });
    expect(await reads.getFaq(viewers.payrollEmployee, mergedIntoHr)).toBeNull();
    expect(await reads.getFaq(viewers.hr, mergedIntoHr)).toMatchObject({ id: ids.hr });
    expect(await reads.getFaq(viewers.payrollEmployee, twoHops)).toBeNull();
  });

  it("lists every FAQ for HR alone, merged ones included, by status and audience", async () => {
    await expect(reads.listFaqsForHr(viewers.payrollEmployee)).rejects.toThrow(/Only HR/);
    await expect(reads.listFaqsForHr(viewers.engineeringManager)).rejects.toThrow(/Only HR/);
    const { faqId: merged } = await service.createFaq(writer, input({ audiences: ["hr"] }), {
      requestId: requestId(),
    });
    await root
      .collection(collections.faqs)
      .updateOne({ _id: oid(merged) }, { $set: { status: "merged", mergedInto: oid(ids.hr) } });

    const all = await reads.listFaqsForHr(viewers.hr);
    const found = all.map((faq) => faq.id);
    for (const id of [...Object.values(ids), merged]) expect(found).toContain(id);
    expect(all.find((faq) => faq.id === ids.payroll)).toEqual({
      id: ids.payroll,
      question: expect.stringContaining("Audience payroll"),
      status: "active",
      audiences: [String(org.departmentId)],
      number: 1,
      updatedAt: expect.any(Date),
    });
    const questions = all.map((faq) => faq.question);
    expect(questions).toEqual([...questions].sort());

    const mergedOnly = await reads.listFaqsForHr(viewers.hr, { status: "merged" });
    expect(mergedOnly.map((faq) => faq.id)).toContain(merged);
    expect(mergedOnly.every((faq) => faq.status === "merged")).toBe(true);
    const forHr = (await reads.listFaqsForHr(viewers.hr, { audience: "hr" })).map((faq) => faq.id);
    expect(forHr).toEqual(expect.arrayContaining([ids.hr, merged]));
    expect(forHr).not.toContain(ids.all);
    const forPayroll = await reads.listFaqsForHr(viewers.hr, {
      audience: String(org.departmentId),
    });
    expect(forPayroll.map((faq) => faq.id)).toEqual([ids.payroll]);
    // A value that is neither a status nor an audience narrows nothing and matches no field.
    const ignored = await reads.listFaqsForHr(viewers.hr, {
      status: { $ne: "x" } as never,
      audience: "everyone",
    });
    expect(ignored.map((faq) => faq.id).sort()).toEqual([...found].sort());
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
