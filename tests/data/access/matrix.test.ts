import { randomBytes, randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import * as actingUserModule from "@/lib/data/access/acting-user";
import * as auditModule from "@/lib/data/access/audit";
import * as orgModule from "@/lib/data/access/org";
import * as peopleModule from "@/lib/data/access/people";
import * as faqsModule from "@/lib/data/access/faqs";
import * as policiesModule from "@/lib/data/access/policies";
import * as questionsModule from "@/lib/data/access/questions";
import * as answersModule from "@/lib/data/access/answers";
import * as formsModule from "@/lib/data/access/forms";
import * as requestsModule from "@/lib/data/access/requests";
import * as approvalsModule from "@/lib/data/access/approvals";
import * as analyticsModule from "@/lib/data/access/analytics";
import * as askModule from "@/lib/data/access/ask";
import * as matchingModule from "@/lib/data/access/matching";
import * as inboxModule from "@/lib/data/access/inbox";
import * as notificationsModule from "@/lib/data/access/notifications";
import * as retrievalModule from "@/lib/data/access/retrieval";
import * as suggestionsModule from "@/lib/data/access/suggestions";
import { createIndexer } from "@/lib/data/internal/indexer/indexer";
import { chunkSearchIndexName } from "@/lib/data/internal/migrations/0015-chunk-search-index";
import { chunkVectorIndexName } from "@/lib/data/internal/migrations/0016-chunk-vector-index";
import { questionVectorIndexName } from "@/lib/data/internal/migrations/0018-question-vectors";
import { storedVector } from "@/lib/data/internal/privileged/question-service";
import { getDatabase } from "@/lib/data/internal/client";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { AccessDenied, isCapabilities, resolveCapabilities } from "@/lib/data/internal/policy";
import { userNames } from "@/lib/data/internal/setup";

import { trustFactorsFor, type TestDatabase } from "../support";
import {
  addMember,
  addOrg,
  addPerson,
  capsFor,
  factorIdFor,
  useAppDatabase,
  type Org,
  sessionFor,
} from "./fixtures";
import {
  matrix,
  matrixEmbedder,
  pendingKinds,
  viewerKinds,
  type Outcome,
  type ViewerKind,
  type World,
} from "./matrix";

const modules: Record<string, Record<string, unknown>> = {
  org: orgModule,
  people: peopleModule,
  audit: auditModule,
  "acting-user": actingUserModule,
  policies: policiesModule,
  faqs: faqsModule,
  retrieval: retrievalModule,
  matching: matchingModule,
  questions: questionsModule,
  ask: askModule,
  analytics: analyticsModule,
  answers: answersModule,
  forms: formsModule,
  requests: requestsModule,
  approvals: approvalsModule,
  inbox: inboxModule,
  notifications: notificationsModule,
  suggestions: suggestionsModule,
};

type Member = Awaited<ReturnType<typeof addMember>>;

async function addWorldForms(
  root: Db,
  org: Org,
  { employee, colleague, teamManager, otherManager, hr }: Record<string, Member>,
  leaver: Document,
) {
  const field = {
    key: "note",
    label: "Note",
    type: "text",
    required: true,
    maxLength: 200,
  };
  const form = async (slug: string, audiences: string[], status = "active") => {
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
      chain: ["manager", "hr"],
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
    return { slug, formId, versionId };
  };
  const forAll = await form("for-all", ["all"]);
  const forHr = await form("for-hr", ["hr"]);
  const forElsewhere = await form("for-elsewhere", [String(org.newId())]);
  const retired = await form("retired", ["all"], "retired");
  const forms = {
    formForAllSlug: forAll.slug,
    formForManagersSlug: (await form("for-managers", ["managers"])).slug,
    formForHrSlug: forHr.slug,
    formForOwnDepartmentSlug: (await form("for-payroll", [String(org.departmentId)])).slug,
    formForOtherDepartmentSlug: forElsewhere.slug,
    retiredFormSlug: retired.slug,
    // By id too, for an FAQ's form link.
    formForAllId: String(forAll.formId),
    formForHrId: String(forHr.formId),
    formForOtherDepartmentId: String(forElsewhere.formId),
    retiredFormId: String(retired.formId),
  };

  // The employee's request, approved by their manager and then rejected by HR, as the request
  // service writes it.
  const requestId = randomUUID();
  const submittedAt = new Date(Date.now() - 3_600_000);
  const finalAt = new Date();
  const shared = {
    formId: forAll.formId,
    formVersionId: forAll.versionId,
    requesterId: employee.authUserId,
    requesterPersonId: employee.person._id,
  };
  await root.collection<Document>(collections.requestRecords).insertOne({
    _id: requestId as never,
    ...shared,
    formNumber: 1,
    submittedAt,
  });
  await root.collection<Document>(collections.requestAnswers).insertOne({
    _id: requestId as never,
    values: { note: "Two days off" },
  });
  const decision = (stepIndex: number, stepKind: string, outcome: string, by: Member) => ({
    _id: org.newId() as never,
    requestId,
    stepIndex,
    stepKind,
    outcome,
    deciderId: by.authUserId,
    deciderPersonId: by.person._id,
    sawVersion: stepIndex + 1,
    at: finalAt,
  });
  const managerStep = decision(0, "manager", "approved", teamManager);
  const hrStep = decision(1, "hr", "rejected", hr);
  await root.collection(collections.requestDecisions).insertMany([managerStep, hrStep] as never[]);
  await root
    .collection(collections.requestNotes)
    .insertOne({ _id: hrStep._id as never, requestId, note: "Not this week." });
  await root.collection<Document>(collections.requests).insertOne({
    _id: requestId as never,
    ...shared,
    chain: ["manager", "hr"],
    state: "rejected",
    step: null,
    currentKind: null,
    steps: [
      { kind: "manager", state: "approved" },
      { kind: "hr", state: "rejected" },
    ],
    submitKey: "0".repeat(32),
    version: 3,
    submittedAt,
    updatedAt: finalAt,
    finalAt,
  });

  // Three pending requests with the form for everyone, for the queues and decision reads.
  const atManagerStep = async (
    requester: { authUserId: string; personId: unknown },
    hoursAgo = 2,
  ) => {
    const step = 0;
    const id = randomUUID();
    const at = new Date(Date.now() - hoursAgo * 3_600_000);
    await root.collection<Document>(collections.requestAnswers).insertOne({
      _id: id as never,
      values: { note: "Pending" },
    });
    await root.collection<Document>(collections.requests).insertOne({
      _id: id as never,
      formId: forAll.formId,
      formVersionId: forAll.versionId,
      requesterId: requester.authUserId,
      requesterPersonId: requester.personId,
      chain: ["manager", "hr"],
      state: "pending",
      step,
      currentKind: "manager",
      steps: [
        { kind: "manager", state: "pending" },
        { kind: "hr", state: "waiting" },
      ],
      submitKey: randomUUID().replaceAll("-", ""),
      version: step + 1,
      submittedAt: at,
      updatedAt: at,
    });
    return id;
  };
  // At the employee's manager's step; at the HR step after the colleague's manager approved; and
  // waiting on a manager who has left, so HR sees it as needing a manager.
  const pendingAtManagerId = await atManagerStep({
    authUserId: employee.authUserId,
    personId: employee.person._id,
  });
  const pendingAtHrId = randomUUID();
  {
    const at = new Date(Date.now() - 3 * 3_600_000);
    await root.collection<Document>(collections.requestAnswers).insertOne({
      _id: pendingAtHrId as never,
      values: { note: "Pending" },
    });
    await root.collection(collections.requestDecisions).insertOne({
      ...decision(0, "manager", "approved", otherManager),
      requestId: pendingAtHrId,
    } as never);
    await root.collection<Document>(collections.requests).insertOne({
      _id: pendingAtHrId as never,
      formId: forAll.formId,
      formVersionId: forAll.versionId,
      requesterId: colleague.authUserId,
      requesterPersonId: colleague.person._id,
      chain: ["manager", "hr"],
      state: "pending",
      step: 1,
      currentKind: "hr",
      steps: [
        { kind: "manager", state: "approved" },
        { kind: "hr", state: "pending" },
      ],
      submitKey: randomUUID().replaceAll("-", ""),
      version: 2,
      submittedAt: at,
      updatedAt: at,
    });
  }
  const stranded = await addPerson(root, org, { managerId: leaver._id });
  const strandedRequestId = await atManagerStep({
    authUserId: randomUUID(),
    personId: stranded._id,
  });
  // The leaver's request, still at their manager's (teamManager's) step: HR's to close.
  const leftRequestId = await atManagerStep({ authUserId: randomUUID(), personId: leaver._id }, 1);
  return {
    ...forms,
    employeeRequestId: requestId,
    pendingAtManagerId,
    pendingAtHrId,
    strandedRequestId,
    leftRequestId,
  };
}

let db: TestDatabase;
let root: Db;
let org: Org;
let world: World;
const viewers = {} as Record<ViewerKind, unknown>;

beforeAll(async () => {
  // The ask box's model and limit come from the server's environment; the matrix runs without
  // the model, so every member's ask is unavailable and nothing is matched or recorded.
  vi.stubEnv("EMBEDDING_MODEL_DIR", "");
  vi.stubEnv("ASK_LIMIT_PER_DAY", "");
  ({ db, root } = await useAppDatabase(import.meta.url));
  // The access log's connection string, with a password known here, so HR's openings record.
  const accessLogPassword = randomUUID();
  await root.command({ updateUser: userNames.accessLog, pwd: accessLogPassword });
  const appUrl = new URL(process.env.MONGODB_URL!);
  process.env.MONGODB_ACCESS_LOG_URL = `mongodb://${userNames.accessLog}:${accessLogPassword}@${appUrl.host}/?directConnection=true&authSource=${db.name}`;
  org = await addOrg(root);

  const teamManager = await addMember(root, org, { role: "manager" });
  const otherManager = await addMember(root, org, { role: "manager" });
  const lonelyManager = await addMember(root, org, { role: "manager" });
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  const peopleHr = await addMember(root, org, { role: "hr", permissions: ["people.manage"] });
  const employee = await addMember(root, org, {}, { managerId: teamManager.person._id });
  const colleague = await addMember(root, org, {}, { managerId: otherManager.person._id });
  await addPerson(root, org, { managerId: hr.person._id });
  const leaver = await addPerson(root, org, {
    managerId: teamManager.person._id,
    employmentStatus: "terminated",
    leftOn: new Date("2026-06-30"),
  });

  await root.collection<Document>(collections.auditEvents).insertOne({
    at: new Date(),
    actor: { kind: "cli" },
    action: "person.update",
    target: { type: "person", id: employee.person._id },
    before: { version: 1 },
    after: { version: 2, changed: ["jobTitle"] },
    requestId: "req-matrix",
  });

  // FAQs as the content service writes them, one for each kind of audience.
  const faq = async (audiences: string[]) => {
    const faqId = org.newId() as never;
    const versionId = org.newId() as never;
    const at = new Date();
    const content = {
      question: `Question for ${audiences.join(" and ")}?`,
      answer: "The answer.",
      audiences,
      phrasings: [],
      linkedSections: [],
    };
    await root.collection<Document>(collections.faqVersions).insertOne({
      _id: versionId,
      faqId,
      number: 1,
      snapshot: content,
      changedBy: hr.authUserId,
      reason: "Created",
      kind: "create",
      at,
    });
    await root.collection<Document>(collections.faqs).insertOne({
      _id: faqId,
      ...content,
      status: "active",
      current: { versionId, number: 1 },
      createdBy: hr.authUserId,
      createdAt: at,
      updatedAt: at,
      version: 1,
    });
    return String(faqId);
  };
  const faqForAllId = await faq(["all"]);
  const faqForHrId = await faq(["hr"]);
  const faqForManagersId = await faq(["managers"]);
  const faqForOwnDepartmentId = await faq([String(org.departmentId)]);
  const faqForOtherDepartmentId = await faq([String(org.newId())]);
  const worldForms = await addWorldForms(
    root,
    org,
    { employee, colleague, teamManager, otherManager, hr },
    leaver,
  );

  // Their searchable chunks, as the indexer builds them, once the search index has them all.
  const indexerDb = await db.as("indexer");
  await createIndexer({
    client: indexerDb.client,
    database: db.name,
    embedder: matrixEmbedder,
  }).reconcile();
  await vi.waitFor(
    async () => {
      const found = await root
        .collection(collections.knowledgeChunks)
        .aggregate([
          { $search: { index: chunkSearchIndexName, text: { query: "Question", path: "text" } } },
        ])
        .toArray();
      expect(found).toHaveLength(5);
      const near = await root
        .collection(collections.knowledgeChunks)
        .aggregate([
          {
            $vectorSearch: {
              index: chunkVectorIndexName,
              path: "embedding",
              queryVector: await matrixEmbedder.embedQuery("Question"),
              numCandidates: 100,
              limit: 100,
              filter: { embeddingModel: { $eq: matrixEmbedder.model } },
            },
          },
        ])
        .toArray();
      expect(near).toHaveLength(5);
    },
    { timeout: 60_000, interval: 250 },
  );

  // A question the employee asked that no FAQ answered, alone in its group. The other members ask
  // nothing, so each must see none of it.
  const employeeQuestionId = randomUUID();
  const questionGroupId = randomUUID();
  const askedOn = new Date(Date.UTC(2026, 11, 1));
  await root.collection(collections.questions).insertOne({
    _id: employeeQuestionId as never,
    askedOn,
    outcome: "not_answered",
    groupId: questionGroupId,
  });
  await root.collection(collections.questionTexts).insertOne({
    _id: employeeQuestionId as never,
    askedBy: employee.authUserId,
    text: "Question nobody has answered yet",
    askedOn,
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  await root.collection(collections.questionGroups).insertOne({
    _id: questionGroupId as never,
    state: "open",
    count: 1,
    representativeId: employeeQuestionId,
    createdOn: askedOn,
    updatedOn: askedOn,
  });
  // Its vector is the search's own query vector, of the search's model, so it would be the
  // nearest of all to every search below if any of them read question vectors.
  const queryVector = await matrixEmbedder.embedQuery("Question");
  await root.collection(collections.questionVectors).insertOne({
    _id: employeeQuestionId as never,
    embedding: storedVector(queryVector),
    embeddingModel: matrixEmbedder.model,
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  await vi.waitFor(
    async () => {
      const near = await root
        .collection(collections.questionVectors)
        .aggregate([
          {
            $vectorSearch: {
              index: questionVectorIndexName,
              path: "embedding",
              queryVector,
              numCandidates: 10,
              limit: 10,
              filter: { embeddingModel: { $eq: matrixEmbedder.model } },
            },
          },
        ])
        .toArray();
      expect(near.map((hit) => String(hit._id))).toContain(employeeQuestionId);
    },
    { timeout: 60_000, interval: 250 },
  );

  // A suggestion of the employee's for the FAQ for everyone, rejected with HR's note; every other
  // viewer, HR included, must see none of it.
  const employeeSuggestionId = randomUUID();
  const suggestedAt = new Date();
  await root.collection(collections.faqSuggestions).insertOne({
    _id: employeeSuggestionId as never,
    faqId: (
      await root
        .collection(collections.faqs)
        .findOne({ $expr: { $eq: [{ $toString: "$_id" }, faqForAllId] } })
    )?._id,
    faqVersionNumber: 1,
    authUserId: employee.authUserId,
    personId: employee.person._id,
    attempt: 0,
    state: "rejected",
    createdAt: suggestedAt,
    expiresAt: new Date(suggestedAt.getTime() + 90 * 86_400_000),
    decidedAt: suggestedAt,
    decidedBy: { personId: hr.person._id, authUserId: hr.authUserId },
  });
  await root.collection(collections.faqSuggestionTexts).insertOne({
    _id: employeeSuggestionId as never,
    reason: "The suggester's own reason",
    wording: null,
    decisionNote: "The answer is already right.",
    expiresAt: new Date(suggestedAt.getTime() + 90 * 86_400_000),
  });

  // A notice for the employee and one for a colleague, marked through the notification service's
  // own login; every other viewer must see neither.
  const noticesPassword = randomBytes(18).toString("base64url");
  await root.command({ updateUser: userNames.notices, pwd: noticesPassword });
  const server = new URL(inject("mongoRootUrl"));
  process.env.MONGODB_NOTICES_URL = `mongodb://${userNames.notices}:${noticesPassword}@${server.host}/?directConnection=true&authSource=${db.name}`;
  const notice = (recipientId: string, id: string): Document => ({
    _id: id as never,
    recipientId,
    kind: "request.approved",
    ref: { type: "request", id: worldForms.employeeRequestId },
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  const employeeNoticeId = "e".repeat(64);
  await root
    .collection<Document>(collections.notifications)
    .insertMany([
      notice(employee.authUserId, employeeNoticeId),
      notice(colleague.authUserId, "c".repeat(64)),
    ]);

  world = {
    employeeNoticeId,
    employeeId: String(employee.person._id),
    teamManagerId: String(teamManager.person._id),
    lonelyManagerId: String(lonelyManager.person._id),
    missingPersonId: String(org.newId()),
    leaverId: String(leaver._id),
    employeeAuthUserId: employee.authUserId,
    faqForAllId,
    faqForHrId,
    faqForManagersId,
    faqForOwnDepartmentId,
    faqForOtherDepartmentId,
    employeeQuestionId,
    questionGroupId,
    employeeSuggestionId,
    ...worldForms,
  };
  const members = { employee, colleague, teamManager, otherManager, lonelyManager, hr, peopleHr };
  for (const [kind, member] of Object.entries(members)) {
    viewers[kind as ViewerKind] = await capsFor(sessionFor(member.authUserId));
  }

  // HR members with people.manage whose second factor is not in order, each as the policy module
  // resolves them: the pending object, never capabilities (the state is checked below).
  const pendingHr = async () =>
    (await addMember(root, org, { role: "hr", permissions: ["people.manage"] })).authUserId;
  const untrusted = { id: "f0000000-0000-4000-8000-00000000beef", type: "totp" };
  const phone = { id: "f0000000-0000-4000-8000-00000000cafe", type: "phone" };
  const aal1 = await pendingHr();
  viewers.hrAal1 = await resolveCapabilities(sessionFor(aal1, { aal: "aal1" }));
  const other = await pendingHr();
  viewers.hrUntrustedFactor = await resolveCapabilities(
    sessionFor(other, { verifiedFactors: [untrusted] }),
  );
  const mixed = await pendingHr();
  viewers.hrOtherFactorType = await resolveCapabilities(
    sessionFor(mixed, { verifiedFactors: [{ id: factorIdFor(mixed), type: "totp" }, phone] }),
  );
  const reset = await pendingHr();
  const session = sessionFor(reset);
  await trustFactorsFor(root, reset, [factorIdFor(reset)], {
    resetAt: new Date((session.issuedAt + 60) * 1000),
  });
  viewers.hrBeforeReset = await resolveCapabilities(session);
  // Frozen and shaped like real capabilities, but not issued by the policy module.
  viewers.forged = Object.freeze({ ...(viewers.peopleHr as object) });
});

afterAll(async () => {
  await getDatabase().client.close();
  await db?.drop();
});

async function outcomeOf(call: () => unknown): Promise<{ error?: Error; result?: unknown }> {
  try {
    return { result: await call() };
  } catch (error) {
    return { error: error as Error };
  }
}

function expectOutcome(actual: { error?: Error; result?: unknown }, expected: Outcome): void {
  if ("deny" in expected) {
    expect(actual.error?.name).toBe(expected.deny);
    return;
  }
  expect(actual.error).toBeUndefined();
  if ("hidden" in expected) {
    expect(
      actual.result === null || (Array.isArray(actual.result) && actual.result.length === 0),
    ).toBe(true);
    return;
  }
  const items = Array.isArray(actual.result) ? actual.result : [actual.result];
  expect(items.length).toBeGreaterThan(0);
  for (const item of items) {
    expect(item).not.toBeNull();
    expect(Object.keys(item as object).sort()).toEqual([...expected.allow.keys].sort());
  }
  if (expected.allow.check) expect(expected.allow.check(actual.result, world)).toBe(true);
}

describe("the pending viewers", () => {
  it.each([
    ["hrAal1", "challenge"],
    ["hrUntrustedFactor", "reset-needed"],
    ["hrOtherFactorType", "reset-needed"],
    ["hrBeforeReset", "reset-needed"],
  ] as const)("%s is a real pending object (%s), not capabilities", (kind, state) => {
    expect(viewers[kind]).toMatchObject({ state });
    expect(isCapabilities(viewers[kind])).toBe(false);
  });

  // The account, membership and reports reads refuse them too.
  it.each(["getPersonAccount", "getMembership", "listReports"])(
    "are refused by every %s entry",
    (fn) => {
      const entries = matrix.filter((entry) => entry.fn === fn);
      expect(entries.length).toBeGreaterThan(0);
      for (const entry of entries) {
        for (const kind of pendingKinds) expect(entry.expect[kind]).toEqual({ deny: "TypeError" });
      }
    },
  );
});

describe.each(matrix)("$module.$fn: $case", (entry) => {
  it.each(viewerKinds)("for %s", async (kind) => {
    const fn = modules[entry.module]?.[entry.fn] as (...args: never[]) => unknown;
    expect(typeof fn).toBe("function");
    expectOutcome(await outcomeOf(() => entry.call(fn, viewers[kind], world)), entry.expect[kind]);
  });
});

describe("accounts that are refused before any read", () => {
  it.each([
    [
      "no membership",
      async () => (await addPerson(root, org)) && "00000000-0000-4000-8000-0000000fffff",
    ],
    [
      "a disabled membership",
      async () => (await addMember(root, org, { status: "disabled" })).authUserId,
    ],
    [
      "a person who has left",
      async () =>
        (
          await addMember(
            root,
            org,
            {},
            { employmentStatus: "terminated", leftOn: new Date("2026-06-30") },
          )
        ).authUserId,
    ],
  ])("%s never gets capabilities", async (_case, setUp) => {
    await expect(resolveCapabilities(sessionFor(await setUp()))).rejects.toBeInstanceOf(
      AccessDenied,
    );
  });
});

describe("the denials come from the access rules, not from missing data", () => {
  // The migration user may read people and audit events. Run as that user, the same queries find
  // the records the access layer refused or hid, so the refusals above are the rules at work.
  it("finds the leaver hidden from non-HR viewers", async () => {
    const admin = await db.as("admin");
    const leavers = await admin
      .collection<Document>(collections.people)
      .find({ employmentStatus: "terminated" })
      .toArray();
    expect(leavers.map((person) => String(person._id))).toContain(world.leaverId);
  });

  it("finds the history refused to non-HR viewers", async () => {
    const admin = await db.as("admin");
    const events = await admin
      .collection<Document>(collections.auditEvents)
      .find({ "target.type": "person" })
      .toArray();
    expect(events.map((event) => String(event.target.id))).toContain(world.employeeId);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
