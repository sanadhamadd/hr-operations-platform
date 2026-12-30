import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import { buildAnswer } from "@/lib/data/access/answers";
import { staleAnswerCounts } from "@/lib/data/access/faqs";
import {
  closeGroup,
  freshGroupClose,
  GroupCloseRefused,
  myQuestions,
  questionGroups,
} from "@/lib/data/access/questions";
import { collections } from "@/lib/data/internal/collections";
import { createFakeEmbedder, type Embedder } from "@/lib/data/internal/embeddings";
import type { Db, Document } from "@/lib/data/internal/connection";
import { questionTextRetentionDays } from "@/lib/data/internal/migrations/0017-questions";
import type { Capabilities } from "@/lib/data/internal/policy";
import { questionVectorIndexName } from "@/lib/data/internal/migrations/0018-question-vectors";
import {
  createContentService,
  type ContentService,
  type FaqInput,
} from "@/lib/data/internal/privileged/content-service";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import {
  createQuestionService,
  normalisedQuestion,
  openKeyOf,
  questionsUser,
  smallCellMinimum,
  utcDay,
  type QuestionService,
} from "@/lib/data/internal/privileged/question-service";
import { nearestQuestionVectors } from "@/lib/data/internal/privileged/transaction";
import { userNames } from "@/lib/data/internal/setup";

import {
  addMember,
  addOrg,
  capsFor,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./access/fixtures";
import type { TestDatabase } from "./support";

// The reads are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

// closeGroup reaches the service through questionService(), which reads a URL this file has no
// password for; it gets the real service the file builds, over the question user's connection.
const shared = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("@/lib/data/internal/privileged/question-service", async (original) => ({
  ...(await original<object>()),
  questionService: () => shared.service,
}));

const dayMs = 86_400_000;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let db: TestDatabase;
let root: Db;
let org: Org;
let questionsDb: Db;
let service: QuestionService;
let employee: { authUserId: string };
let colleague: { authUserId: string };
let hr: { authUserId: string };

/** The model grouping by meaning runs with here: texts sharing nine of ten words score 0.9. */
const fake = createFakeEmbedder({ model: "fake-groups" });
const joinThreshold = 0.85;
/** A service grouping by meaning with the fake model; its clock reads `at` when given. */
const meaningService = (at?: () => Date) =>
  createQuestionService({
    client: questionsDb.client,
    database: db.name,
    grouping: { model: fake.model, joinThreshold },
    ...(at ? { now: at } : {}),
  });
/** A service whose clock reads `at`, for asks on another day. */
const serviceAt = (at: () => Date) =>
  createQuestionService({ client: questionsDb.client, database: db.name, now: at });
const as = (member: { authUserId: string }) => actingUser({ userId: member.authUserId });
const questionOf = (id: string) =>
  root.collection<Document>(collections.questions).findOne({ _id: id as never });
const textOf = (id: string) =>
  root.collection<Document>(collections.questionTexts).findOne({ _id: id as never });
const groupOf = (id: string) =>
  root.collection<Document>(collections.questionGroups).findOne({ _id: id as never });
let sequence = 0;
const fresh = (words = "How do I claim travel expenses") => `${words} ${++sequence}?`;
const settled = <T>(promises: Promise<T>[]) => Promise.allSettled(promises);
const codeOf = (result: PromiseSettledResult<unknown>) =>
  result.status === "fulfilled" ? "ok" : (result.reason as { code?: string }).code;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  questionsDb = await db.as("questions");
  service = createQuestionService({ client: questionsDb.client, database: db.name });
  shared.service = service;
  org = await addOrg(root);
  employee = await addMember(root, org);
  colleague = await addMember(root, org);
  hr = await addMember(root, org, { role: "hr", permissions: [] });
  await questionVectorsQueryable();
}, 180_000);

/**
 * Waits until the question vectors' search index is ready and answers a search. Until then a
 * vector search fails ("index not initialized") and the service groups by words alone, as it
 * should; tests of grouping by meaning need the index itself.
 */
async function questionVectorsQueryable() {
  const vectors = (await db.as("root")).collection(collections.questionVectors);
  await vi.waitFor(
    async () => {
      const [index] = await vectors.listSearchIndexes(questionVectorIndexName).toArray();
      expect(index).toMatchObject({ status: "READY", queryable: true });
      await vectors
        .aggregate([
          {
            $vectorSearch: {
              index: questionVectorIndexName,
              path: "embedding",
              queryVector: await fake.embedQuery("ready"),
              numCandidates: 1,
              limit: 1,
            },
          },
        ])
        .toArray();
    },
    { timeout: 170_000, interval: 500 },
  );
}

afterAll(async () => {
  await db?.drop();
});

describe("the question user", () => {
  it("is the one setup creates", () => {
    expect(questionsUser).toBe(userNames.questions);
  });

  it("is the only user the service accepts, for its own database", async () => {
    const content = await db.as("contentAdmin");
    expect(() => createQuestionService({ client: content.client, database: db.name })).toThrow(
      /question user/,
    );
    expect(() => createQuestionService({ client: questionsDb.client, database: "other" })).toThrow(
      /question user/,
    );
  });
});

describe("recording a question", () => {
  it("keeps the words apart from an anonymous question with a random id and a UTC day", async () => {
    const text = fresh();
    const { questionId, groupId } = await service.recordAsk(as(employee), {
      text,
      outcome: "not_answered",
    });
    expect(questionId).toMatch(uuidPattern);
    expect(groupId).toMatch(uuidPattern);
    const question = await questionOf(questionId);
    expect(Object.keys(question ?? {}).sort()).toEqual(["_id", "askedOn", "groupId", "outcome"]);
    expect(question?.askedOn).toEqual(utcDay(new Date()));
    const words = await textOf(questionId);
    expect(words).toMatchObject({ askedBy: employee.authUserId, text, askedOn: question?.askedOn });
    const kept = (words?.expiresAt as Date).getTime() - Date.now();
    expect(Math.abs(kept - questionTextRetentionDays * dayMs)).toBeLessThan(60_000);
    expect(questionTextRetentionDays).toBe(90);
    const group = await groupOf(String(groupId));
    expect(Object.keys(group ?? {}).sort()).toEqual(
      ["_id", "count", "createdOn", "representativeId", "state", "updatedOn"].sort(),
    );
    expect(group?.createdOn).toEqual(utcDay(new Date()));
  });

  it("refuses words too short or too long, and an outcome without its FAQ", async () => {
    for (const text of ["hi", " a ", "x".repeat(301)]) {
      await expect(
        service.recordAsk(as(employee), { text, outcome: "not_answered" }),
      ).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(
      service.recordAsk(as(employee), { text: fresh(), outcome: "answered" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      service.recordAsk(as(employee), {
        text: fresh(),
        outcome: "not_answered",
        faqId: "0123456789abcdef01234567",
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    for (const candidateIds of [
      [],
      ["0123456789abcdef01234567", "0123456789abcdef01234567"],
      [
        "0123456789abcdef01234561",
        "0123456789abcdef01234562",
        "0123456789abcdef01234563",
        "0123456789abcdef01234564",
      ],
    ]) {
      await expect(
        service.recordAsk(as(employee), { text: fresh(), outcome: "possible", candidateIds }),
      ).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(
      service.recordAsk(as(employee), {
        text: fresh(),
        outcome: "possible",
        faqId: "0123456789abcdef01234567",
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses someone who is not an active member", async () => {
    const disabled = await addMember(root, org, { status: "disabled" });
    await expect(
      service.recordAsk(as(disabled), { text: fresh(), outcome: "not_answered" }),
    ).rejects.toMatchObject({ code: "not_authorized" });
  });
});

describe("grouping by the exact words", () => {
  it("puts identical questions asked at once into one group, case, spaces and quotes aside", async () => {
    for (let round = 0; round < 10; round++) {
      const words = `What’s the notice period, round ${round}`;
      const variants = [
        `${words}?`,
        `  what's the NOTICE period,  round ${round}  `,
        `${words.toUpperCase()}!`,
        `What's   the notice period, round ${round}.`,
        `${words}`,
      ];
      const results = await Promise.all(
        variants.map((text) => service.recordAsk(as(employee), { text, outcome: "not_answered" })),
      );
      const groups = new Set(results.map((result) => result.groupId));
      expect(groups.size).toBe(1);
      expect((await groupOf(String([...groups][0])))?.count).toBe(5);
    }
    expect(normalisedQuestion("“Leave”  Policy?!")).toBe('"leave" policy');
  });

  it("never joins a resolved group: the same words open a new one, and the close is audited with its reason", async () => {
    const text = fresh("When are payslips sent");
    const first = await service.recordAsk(as(employee), { text, outcome: "not_answered" });
    const groupId = String(first.groupId);
    const reason = "Covered by the payroll calendar";
    await expect(
      service.resolveGroup(as(employee), groupId, { reason, requestId: "req-q-1" }),
    ).rejects.toMatchObject({ code: "not_authorized" });
    await service.resolveGroup(as(hr), groupId, { reason: `  ${reason} `, requestId: "req-q-1" });
    await expect(
      service.resolveGroup(as(hr), groupId, { reason, requestId: "req-q-2" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await groupOf(groupId)).toMatchObject({ state: "resolved", resolvedBy: hr.authUserId });
    const audit = await root
      .collection(collections.auditEvents)
      .findOne({ "target.type": "question_group", "target.id": groupId });
    expect(audit).toMatchObject({
      action: "questions.group_resolved",
      requestId: "req-q-1",
      actor: { kind: "person", authUserId: hr.authUserId },
      // A count under five is not recorded, as it is not shown.
      before: { state: "open", countBand: "under_5" },
      after: { state: "resolved" },
      reason,
    });

    const again = await service.recordAsk(as(colleague), { text, outcome: "not_answered" });
    expect(again.groupId).not.toBe(groupId);
    expect(await groupOf(groupId)).toMatchObject({ count: 1, state: "resolved" });
  });
});

describe("closing a group without an FAQ", () => {
  const openGroup = async () => {
    const first = await service.recordAsk(as(employee), {
      text: fresh("Can I bring a guest to the office"),
      outcome: "not_answered",
    });
    return String(first.groupId);
  };
  const closeWith = (groupId: string, reason: unknown) =>
    service.resolveGroup(as(hr), groupId, { reason: reason as string, requestId: "req-q-close" });

  it("needs a reason under the shared text rule, and refuses without changing the group", async () => {
    const groupId = await openGroup();
    for (const reason of [
      undefined,
      "",
      "   ",
      "x".repeat(501),
      "two\nlines",
      "<b>bold</b>",
      "hidden\u200bmark",
      { $ne: "" },
    ]) {
      await expect(closeWith(groupId, reason)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(await groupOf(groupId)).toMatchObject({ state: "open" });
    await closeWith(groupId, "x".repeat(500));
    expect(await groupOf(groupId)).toMatchObject({ state: "resolved" });
  });

  it("removes the group's open key and tells nobody", async () => {
    const groupId = await openGroup();
    const events = root.collection(collections.questionEvents);
    const before = await events.countDocuments();
    expect(await root.collection(collections.openKeys).countDocuments({ groupId })).toBe(1);
    const reason = `Not something HR answers ${randomUUID()}`;
    await closeWith(groupId, reason);
    expect(await root.collection(collections.openKeys).countDocuments({ groupId })).toBe(0);
    expect(await events.countDocuments()).toBe(before);
    // The reason is in the audit envelope's own field and nowhere else.
    const audits = await root
      .collection(collections.auditEvents)
      .find({ "target.id": groupId })
      .toArray();
    expect(audits.map((audit) => audit.reason)).toEqual([reason]);
    const elsewhere = audits.map((audit) => JSON.stringify({ ...audit, reason: null }));
    expect(elsewhere.join("")).not.toContain(reason);
  });

  /** A proof as requireHrAction issues one, `age` seconds old, in the registry it checks. */
  const proofFor = (member: { authUserId: string }, age = 0) => {
    const proof = Object.freeze({
      authUserId: member.authUserId,
      at: Date.now() / 1000 - age,
      returnTo: "/admin/faq",
    });
    const registry = Object.getOwnPropertyDescriptor(
      globalThis,
      Symbol.for("hr-operations-platform.fresh-proofs"),
    )?.value as WeakSet<object>;
    registry.add(proof);
    return proof as never;
  };

  it("lets an HR member with a fresh code close a group, and refuses anyone else", async () => {
    const groupId = await openGroup();
    const hrCaps = await capsFor(sessionFor(hr.authUserId));
    const employeeCaps = await capsFor(sessionFor(employee.authUserId));
    const close = (proof: never, caps: Capabilities, id = groupId) =>
      closeGroup(proof, caps, id, "Answered in the handbook", { requestId: "req-q-access" });
    expect(freshGroupClose).toBe(300);
    await expect(close(proofFor(hr, 301), hrCaps)).rejects.toThrow(TypeError);
    await expect(close(proofFor(hr), employeeCaps)).rejects.toThrow(TypeError);
    await expect(close(proofFor(employee), employeeCaps)).rejects.toMatchObject({
      name: "GroupCloseRefused",
      code: "not_authorized",
    });
    expect(await groupOf(groupId)).toMatchObject({ state: "open" });
    await close(proofFor(hr), hrCaps);
    expect(await groupOf(groupId)).toMatchObject({ state: "resolved", resolvedBy: hr.authUserId });
    const again = await close(proofFor(hr), hrCaps).catch((error: unknown) => error);
    expect(again).toBeInstanceOf(GroupCloseRefused);
    expect(again).toMatchObject({ code: "conflict" });
  });

  it("refuses a malformed or unknown group id", async () => {
    await expect(closeWith("not-a-group", "Reason")).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(closeWith("00000000-0000-4000-8000-000000000000", "Reason")).rejects.toMatchObject(
      { code: "not_found" },
    );
  });
});

describe("settling a possible match", () => {
  const candidateIds = [
    "0123456789abcdef01234561",
    "0123456789abcdef01234562",
    "0123456789abcdef01234563",
  ];
  const possible = (member: { authUserId: string }, text = fresh()) =>
    service.recordAsk(as(member), { text, outcome: "possible", candidateIds });
  const faqOf = async (id: string) => String((await questionOf(id))?.faqId);

  it("keeps the FAQs offered, best first, and no answer yet", async () => {
    const { questionId } = await possible(employee);
    const question = await questionOf(questionId);
    expect(question?.candidateIds.map(String)).toEqual(candidateIds);
    expect(question).not.toHaveProperty("faqId");
  });

  it.each([0, 1, 2])("records the offered FAQ the asker chose: candidate %i", async (index) => {
    const { questionId } = await possible(employee);
    await service.settleAsk(as(employee), questionId, "answered", candidateIds[index]);
    expect(await questionOf(questionId)).toMatchObject({ outcome: "answered" });
    expect(await faqOf(questionId)).toBe(candidateIds[index]);
  });

  it("refuses an FAQ that was not offered, and an answer without one", async () => {
    const { questionId } = await possible(employee);
    await expect(
      service.settleAsk(as(employee), questionId, "answered", "0123456789abcdef01234569"),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(service.settleAsk(as(employee), questionId, "answered")).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(
      service.settleAsk(as(employee), questionId, "sent_to_hr", candidateIds[0]),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await questionOf(questionId)).toMatchObject({ outcome: "possible" });
  });

  it("is the asker's alone, from possible only, and once", async () => {
    const { questionId } = await possible(employee);
    await expect(
      service.settleAsk(as(colleague), questionId, "answered", candidateIds[0]),
    ).rejects.toMatchObject({ code: "not_found" });
    const results = await settled([
      service.settleAsk(as(employee), questionId, "answered", candidateIds[1]),
      service.settleAsk(as(employee), questionId, "answered", candidateIds[2]),
    ]);
    expect(results.map(codeOf).sort()).toEqual(["conflict", "ok"]);
    expect((await questionOf(questionId))?.outcome).toBe("answered");

    const unanswered = await service.recordAsk(as(employee), {
      text: fresh(),
      outcome: "not_answered",
    });
    await expect(
      service.settleAsk(as(employee), unanswered.questionId, "sent_to_hr"),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("groups a question sent to HR", async () => {
    const text = fresh("Can I carry over leave");
    const unanswered = await service.recordAsk(as(colleague), { text, outcome: "not_answered" });
    const { questionId } = await possible(employee, text);
    const { groupId } = await service.settleAsk(as(employee), questionId, "sent_to_hr");
    expect(groupId).toBe(unanswered.groupId);
    expect(await questionOf(questionId)).toMatchObject({ outcome: "sent_to_hr", groupId });
    expect((await groupOf(String(groupId)))?.count).toBe(2);
  });
});

describe("answer records", () => {
  const faqId = "0123456789abcdef01234571";
  const other = "0123456789abcdef01234572";
  const faq = (id = faqId, version = 4) => ({ kind: "faq" as const, id, version });
  const section = (sectionId: string, policyId = "0123456789abcdef01234581") => ({
    kind: "policy_section" as const,
    policyId,
    versionId: "0123456789abcdef01234591",
    sectionId,
  });
  const cited = [faq(), section("0123456789abcdef"), section("fedcba9876543210")];
  const stored = (question: Document | null) =>
    (question?.citations as Document[] | undefined)?.map((citation) =>
      Object.fromEntries(Object.entries(citation).map(([key, value]) => [key, String(value)])),
    );
  const storedCited = [
    { kind: "faq", faqId, version: "4" },
    section("0123456789abcdef"),
    section("fedcba9876543210"),
  ];

  it("keeps what an answered ask cited, the FAQ first, by id and version", async () => {
    const { questionId } = await service.recordAsk(as(employee), {
      text: fresh(),
      outcome: "answered",
      faqId,
      citations: cited,
    });
    const question = await questionOf(questionId);
    expect(stored(question)).toEqual(storedCited);
    expect(question?.citations[0].version).toBe(4);
    const plain = await service.recordAsk(as(employee), {
      text: fresh(),
      outcome: "answered",
      faqId,
    });
    expect(await questionOf(plain.questionId)).not.toHaveProperty("citations");
  });

  it("keeps what the chosen FAQ's answer cited when a possible match is settled", async () => {
    const { questionId } = await service.recordAsk(as(employee), {
      text: fresh(),
      outcome: "possible",
      candidateIds: [other, faqId],
    });
    await service.settleAsk(as(employee), questionId, "answered", faqId, { citations: cited });
    expect(await questionOf(questionId)).toMatchObject({ outcome: "answered" });
    expect(stored(await questionOf(questionId))).toEqual(storedCited);
  });

  it("refuses citations that do not start with the answered FAQ's, or are malformed", async () => {
    const many = Array.from({ length: 21 }, (_, index) =>
      section(index.toString(16).padStart(16, "0")),
    );
    for (const citations of [
      [],
      [section("0123456789abcdef")],
      [faq(other)],
      [faq(faqId, 0)],
      [faq(faqId, 1.5)],
      [{ ...faq(), text: "quoted" }],
      [faq(), faq()],
      [faq(), section("0123456789abcdef"), section("0123456789abcdef")],
      [faq(), { ...section("0123456789abcdef"), heading: "Leave" }],
      [faq(), section("s1")],
      [faq(), section("0123456789abcdef", "not-an-id")],
      [faq(), ...many],
      "citations",
    ]) {
      await expect(
        service.recordAsk(as(employee), {
          text: fresh(),
          outcome: "answered",
          faqId,
          citations: citations as never,
        }),
      ).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(
      service.recordAsk(as(employee), {
        text: fresh(),
        outcome: "not_answered",
        citations: [faq()],
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    const { questionId } = await service.recordAsk(as(employee), {
      text: fresh(),
      outcome: "possible",
      candidateIds: [other, faqId],
    });
    await expect(
      service.settleAsk(as(employee), questionId, "answered", faqId, { citations: [faq(other)] }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      service.settleAsk(as(employee), questionId, "sent_to_hr", undefined, {
        citations: [faq()],
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await questionOf(questionId)).toMatchObject({ outcome: "possible" });
    expect(await questionOf(questionId)).not.toHaveProperty("citations");
  });
});

describe("whether an answer helped", () => {
  const faqId = "0123456789abcdef01234573";
  const answered = (member = employee) =>
    service.recordAsk(as(member), { text: fresh(), outcome: "answered", faqId });

  it("keeps the asker's yes or no, with the UTC day and nothing else", async () => {
    const { questionId } = await answered();
    await service.markHelpful(as(employee), questionId, false);
    const question = await questionOf(questionId);
    expect(question).toMatchObject({ helpful: false, helpfulOn: utcDay(new Date()) });
    expect(Object.keys(question ?? {}).sort()).toEqual([
      "_id",
      "askedOn",
      "faqId",
      "helpful",
      "helpfulOn",
      "outcome",
    ]);
  });

  it("works for a possible match settled as answered", async () => {
    const { questionId } = await service.recordAsk(as(employee), {
      text: fresh(),
      outcome: "possible",
      candidateIds: [faqId],
    });
    await expect(service.markHelpful(as(employee), questionId, true)).rejects.toMatchObject({
      code: "conflict",
    });
    await service.settleAsk(as(employee), questionId, "answered", faqId);
    await service.markHelpful(as(employee), questionId, true);
    expect(await questionOf(questionId)).toMatchObject({ helpful: true });
  });

  it("is refused a second time, for another member, and once the words have expired", async () => {
    const { questionId } = await answered();
    await expect(service.markHelpful(as(colleague), questionId, true)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(service.markHelpful(as(hr), questionId, true)).rejects.toMatchObject({
      code: "not_found",
    });
    await service.markHelpful(as(employee), questionId, true);
    await expect(service.markHelpful(as(employee), questionId, false)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await questionOf(questionId)).toMatchObject({ helpful: true });

    // Words past their expiry count as gone even before the TTL monitor deletes them.
    const old = new Date(Date.now() - (questionTextRetentionDays + 1) * dayMs);
    const expired = await serviceAt(() => old).recordAsk(as(employee), {
      text: fresh(),
      outcome: "answered",
      faqId,
    });
    await expect(service.markHelpful(as(employee), expired.questionId, true)).rejects.toMatchObject(
      { code: "not_found" },
    );
    expect(await questionOf(expired.questionId)).not.toHaveProperty("helpful");
  });

  it("is refused for a question that was not answered", async () => {
    const unanswered = await service.recordAsk(as(employee), {
      text: fresh(),
      outcome: "not_answered",
    });
    const sent = await service.recordAsk(as(employee), {
      text: fresh(),
      outcome: "possible",
      candidateIds: [faqId],
    });
    await service.settleAsk(as(employee), sent.questionId, "sent_to_hr");
    for (const { questionId } of [unanswered, sent]) {
      await expect(service.markHelpful(as(employee), questionId, true)).rejects.toMatchObject({
        code: "conflict",
      });
      expect(await questionOf(questionId)).not.toHaveProperty("helpful");
    }
  });

  it("refuses a malformed id or answer", async () => {
    const { questionId } = await answered();
    for (const [id, helpful] of [
      ["not-a-question", true],
      [questionId, "yes"],
      [questionId, 1],
      [questionId, null],
    ] as const) {
      await expect(service.markHelpful(as(employee), id, helpful as never)).rejects.toMatchObject({
        code: "invalid_input",
      });
    }
    await expect(service.markHelpful(as(employee), randomUUID(), true)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("is set once when the asker marks it many times at once", async () => {
    const { questionId } = await answered();
    const choices = [true, false, true, false, true, false, true, false];
    const results = await settled(
      choices.map((helpful) => service.markHelpful(as(employee), questionId, helpful)),
    );
    const codes = results.map(codeOf);
    expect(codes.filter((code) => code === "ok")).toHaveLength(1);
    expect(codes.filter((code) => code !== "ok")).toEqual(Array(7).fill("conflict"));
    const winner = choices[codes.indexOf("ok")];
    expect(await questionOf(questionId)).toMatchObject({ helpful: winner });
  });
});

describe("an answer that changed or went since", () => {
  let content: ContentService;
  let writer: ReturnType<typeof actingUser>;
  let asker: { authUserId: string };
  let askerCaps: Capabilities;
  let hrCaps: Capabilities;
  let next = 0;
  const reqId = () => `req-stale-${++next}`;

  beforeAll(async () => {
    const contentAdmin = await db.as("contentAdmin");
    content = createContentService({ client: contentAdmin.client, database: db.name });
    writer = actingUser({ userId: hr.authUserId });
    asker = await addMember(root, org);
    askerCaps = await capsFor(sessionFor(asker.authUserId));
    hrCaps = await capsFor(sessionFor(hr.authUserId));
  });

  type Policy = { policyId: string; sectionId: string; version: number };

  async function policy(): Promise<Policy> {
    const { policyId } = await content.createPolicy(writer, {
      slug: `stale-policy-${++next}`,
      title: "Leave",
    });
    const { sectionIds, version } = await content.saveDraft(writer, policyId, 1, {
      title: "Leave",
      sections: [{ heading: "Carry-over", body: "Up to five days carry over." }],
    });
    const published = await content.publish(writer, policyId, version, "First");
    return { policyId, sectionId: sectionIds[0]!, version: published.version };
  }

  async function republish(cited: Policy) {
    const { version } = await content.saveDraft(writer, cited.policyId, cited.version, {
      title: "Leave",
      sections: [{ sectionId: cited.sectionId, heading: "Carry-over", body: "Now ten days." }],
    });
    cited.version = (await content.publish(writer, cited.policyId, version, "Next")).version;
  }

  const faqInput = (change: Partial<FaqInput> = {}): FaqInput => ({
    question: `Stale question ${++next}?`,
    answer: `Stale answer ${next}.`,
    audiences: ["all"],
    phrasings: [],
    linkedSections: [],
    ...change,
  });

  async function faq(links: Policy[] = [], change: Partial<FaqInput> = {}) {
    const input = faqInput({
      linkedSections: links.map(({ policyId, sectionId }) => ({ policyId, sectionId })),
      ...change,
    });
    const { faqId, version } = await content.createFaq(writer, input, { requestId: reqId() });
    return { faqId, version, input };
  }

  /** Records an answered ask with the citations of the answer built for the asker now. */
  async function answered(faqId: string, member = asker, caps = askerCaps) {
    const answer = await buildAnswer(caps, faqId);
    if (!answer) throw new Error("The FAQ did not answer.");
    const { questionId } = await service.recordAsk(as(member), {
      text: fresh("Stale check"),
      outcome: "answered",
      faqId: answer.faq.id,
      citations: answer.citations,
    });
    return questionId;
  }

  const stateOf = async (questionId: string) => {
    const found = (await myQuestions(askerCaps)).find((question) => question.id === questionId);
    if (!found) throw new Error("The question is not listed.");
    return { changed: found.answerChanged, gone: found.answerGone };
  };

  it("marks an answer changed when a policy it cited is published again, and only then", async () => {
    const [cited, uncited] = [await policy(), await policy()];
    const { faqId } = await faq([cited]);
    const questionId = await answered(faqId);
    expect(await stateOf(questionId)).toEqual({ changed: false, gone: false });
    await republish(uncited);
    expect(await stateOf(questionId)).toEqual({ changed: false, gone: false });
    await republish(cited);
    expect(await stateOf(questionId)).toEqual({ changed: true, gone: false });
  });

  it("marks an answer changed when its FAQ is edited, or merged into one the asker reads", async () => {
    const edited = await faq();
    const editedQuestion = await answered(edited.faqId);
    await content.editFaq(
      writer,
      edited.faqId,
      edited.version,
      { ...edited.input, answer: "Thirty days." },
      { reason: "New rule", requestId: reqId() },
    );
    expect(await stateOf(editedQuestion)).toEqual({ changed: true, gone: false });

    const [merged, survivor] = [await faq(), await faq()];
    const mergedQuestion = await answered(merged.faqId);
    await content.mergeFaq(writer, merged.faqId, merged.version, survivor.faqId, survivor.version, {
      reason: "Same question",
      requestId: reqId(),
    });
    expect(await stateOf(mergedQuestion)).toEqual({ changed: true, gone: false });
  });

  it("shows an answer the asker can no longer read as gone, naming nothing of it", async () => {
    const moved = await faq();
    const movedQuestion = await answered(moved.faqId);
    await content.editFaq(
      writer,
      moved.faqId,
      moved.version,
      { ...moved.input, audiences: ["managers"] },
      { reason: "Managers only", requestId: reqId() },
    );
    expect(await stateOf(movedQuestion)).toEqual({ changed: false, gone: true });

    const [merged, survivor] = [await faq(), await faq([], { audiences: ["managers"] })];
    const mergedQuestion = await answered(merged.faqId);
    await content.mergeFaq(writer, merged.faqId, merged.version, survivor.faqId, survivor.version, {
      reason: "Managers only now",
      requestId: reqId(),
    });
    expect(await stateOf(mergedQuestion)).toEqual({ changed: false, gone: true });

    const listed = JSON.stringify(await myQuestions(askerCaps));
    for (const secret of [
      moved.faqId,
      moved.input.question,
      moved.input.answer,
      merged.faqId,
      survivor.faqId,
      survivor.input.answer,
    ]) {
      expect(listed).not.toContain(secret);
    }
  });

  it("never marks an answer recorded without citations as changed, only as gone", async () => {
    const plain = await faq();
    const { questionId } = await service.recordAsk(as(asker), {
      text: fresh("Stale check"),
      outcome: "answered",
      faqId: plain.faqId,
    });
    await content.editFaq(
      writer,
      plain.faqId,
      plain.version,
      { ...plain.input, answer: "Changed." },
      { reason: "Edit", requestId: reqId() },
    );
    expect(await stateOf(questionId)).toEqual({ changed: false, gone: false });
    await content.editFaq(
      writer,
      plain.faqId,
      plain.version + 1,
      { ...plain.input, audiences: ["managers"] },
      { reason: "Managers only", requestId: reqId() },
    );
    expect(await stateOf(questionId)).toEqual({ changed: false, gone: true });
  });

  it("never marks a merged answer recorded without citations as changed, only as gone", async () => {
    const plainly = async (faqId: string) =>
      (
        await service.recordAsk(as(asker), {
          text: fresh("Stale check"),
          outcome: "answered",
          faqId,
        })
      ).questionId;
    const [merged, survivor] = [await faq(), await faq()];
    const mergedQuestion = await plainly(merged.faqId);
    await content.mergeFaq(writer, merged.faqId, merged.version, survivor.faqId, survivor.version, {
      reason: "Same question",
      requestId: reqId(),
    });
    expect(await stateOf(mergedQuestion)).toEqual({ changed: false, gone: false });

    const [hidden, managers] = [await faq(), await faq([], { audiences: ["managers"] })];
    const hiddenQuestion = await plainly(hidden.faqId);
    await content.mergeFaq(writer, hidden.faqId, hidden.version, managers.faqId, managers.version, {
      reason: "Managers only now",
      requestId: reqId(),
    });
    expect(await stateOf(hiddenQuestion)).toEqual({ changed: false, gone: true });
  });

  it("marks an answer whose FAQ HR only confirmed as changed, since its version moved on", async () => {
    const confirmed = await faq();
    const questionId = await answered(confirmed.faqId);
    // As a policy publish leaves an FAQ linking a changed section.
    const Id = (org.newId() as object).constructor as new (hex: string) => unknown;
    await root
      .collection(collections.faqs)
      .updateOne({ _id: new Id(confirmed.faqId) } as never, { $set: { status: "needs_review" } });
    await content.confirmFaq(writer, confirmed.faqId, confirmed.version, { requestId: reqId() });
    expect(await stateOf(questionId)).toEqual({ changed: true, gone: false });
  });

  describe("with many cited policies", () => {
    const sectionId = "0123456789abcdef";
    /** Policies stored as published, with only what the check reads, outside the content service. */
    async function storedPolicies(count: number) {
      const made = Array.from({ length: count }, () => ({
        _id: org.newId(),
        versionId: org.newId(),
      }));
      await root.collection(collections.policies).insertMany(
        made.map(({ _id, versionId }) => ({
          _id,
          slug: `cited-${String(_id)}`,
          published: { versionId },
        })) as never,
        { bypassDocumentValidation: true },
      );
      return made;
    }
    const sectionOf = (cited: { _id: unknown; versionId: unknown }) => ({
      kind: "policy_section" as const,
      policyId: String(cited._id),
      versionId: String(cited.versionId),
      sectionId,
    });
    async function citing(
      faqId: string,
      version: number,
      cited: { _id: unknown; versionId: unknown }[],
    ) {
      const { questionId } = await service.recordAsk(as(asker), {
        text: fresh("Stale check"),
        outcome: "answered",
        faqId,
        citations: [{ kind: "faq", id: faqId, version }, ...cited.map(sectionOf)],
      });
      return questionId;
    }

    it("reads every one of 201 distinct cited policies, so none is taken as changed", async () => {
      const { faqId, version } = await faq();
      const policies = await storedPolicies(201);
      const [shared, ...rest] = policies;
      // Eleven answers, each citing the shared policy and up to 19 others: 211 citations, 201 policies.
      const questionIds: string[] = [];
      for (let at = 0; at < rest.length; at += 19) {
        questionIds.push(await citing(faqId, version, [shared!, ...rest.slice(at, at + 19)]));
      }
      expect(questionIds).toHaveLength(11);
      const states = await Promise.all(questionIds.map(stateOf));
      expect(states.every((state) => !state.changed && !state.gone)).toBe(true);

      // The last policy, read in the second batch, is published again: only its answer changed.
      await root.collection(collections.policies).updateOne(
        { _id: rest.at(-1)!._id } as never,
        {
          $set: { "published.versionId": org.newId() },
        },
        { bypassDocumentValidation: true },
      );
      const after = await Promise.all(questionIds.map(stateOf));
      expect(after.map((state) => state.changed)).toEqual([...Array(10).fill(false), true]);
    });

    it("takes a policy withdrawn since as a change, and an id that matches no policy as none", async () => {
      const { faqId, version } = await faq();
      const [withdrawn, kept] = await storedPolicies(2);
      const withdrawnQuestion = await citing(faqId, version, [withdrawn!]);
      const unknownQuestion = await citing(faqId, version, [
        kept!,
        { _id: org.newId(), versionId: org.newId() },
      ]);
      expect(await stateOf(withdrawnQuestion)).toEqual({ changed: false, gone: false });
      await root
        .collection(collections.policies)
        .updateOne(
          { _id: withdrawn!._id } as never,
          { $unset: { published: "" } },
          { bypassDocumentValidation: true },
        );
      expect(await stateOf(withdrawnQuestion)).toEqual({ changed: true, gone: false });
      expect(await stateOf(unknownQuestion)).toEqual({ changed: false, gone: false });
    });
  });

  it("is false for questions that were not answered", async () => {
    const { questionId } = await service.recordAsk(as(asker), {
      text: fresh("Stale check"),
      outcome: "not_answered",
    });
    expect(await stateOf(questionId)).toEqual({ changed: false, gone: false });
  });

  it("counts answers from older versions for HR, never exactly under five", async () => {
    const [many, few, none, plain] = [await faq(), await faq(), await faq(), await faq()];
    for (let index = 0; index < 6; index++) await answered(many.faqId);
    for (let index = 0; index < 3; index++) await answered(few.faqId);
    await answered(none.faqId);
    await service.recordAsk(as(asker), {
      text: fresh("Stale check"),
      outcome: "answered",
      faqId: plain.faqId,
    });
    const ids = [many, few, none, plain].map((entry) => entry.faqId);
    expect(await staleAnswerCounts(hrCaps, ids)).toEqual({});

    for (const entry of [many, few, plain]) {
      await content.editFaq(
        writer,
        entry.faqId,
        entry.version,
        { ...entry.input, answer: "Changed." },
        { reason: "Edit", requestId: reqId() },
      );
    }
    // A new answer from the current version is not counted.
    await answered(many.faqId);
    expect(await staleAnswerCounts(hrCaps, ids)).toEqual({
      [many.faqId]: { count: 6, countBand: "5_or_more" },
      [few.faqId]: { count: null, countBand: "under_5" },
    });
    await expect(staleAnswerCounts(askerCaps, ids)).rejects.toThrow("Only HR");
  });
});

describe("the daily count", () => {
  it("counts only the asker's own questions of the current UTC day", async () => {
    const member = await addMember(root, org);
    const before = new Date("2026-03-01T23:59:59Z");
    const after = new Date("2026-03-02T00:00:00Z");
    await serviceAt(() => before).recordAsk(as(member), { text: fresh(), outcome: "not_answered" });
    await serviceAt(() => after).recordAsk(as(member), { text: fresh(), outcome: "not_answered" });
    await serviceAt(() => after).recordAsk(as(member), { text: fresh(), outcome: "not_answered" });
    await serviceAt(() => after).recordAsk(as(colleague), {
      text: fresh(),
      outcome: "not_answered",
    });
    const count = await serviceAt(() => after).asksToday(as(member));
    expect(typeof count).toBe("number");
    expect(count).toBe(2);
    expect(await serviceAt(() => before).asksToday(as(member))).toBe(1);
    expect(await serviceAt(() => new Date("2026-03-03T12:00:00Z")).asksToday(as(member))).toBe(0);
    // Both stores of the day agree.
    const days = await root
      .collection(collections.questionTexts)
      .find({ askedBy: member.authUserId }, { projection: { askedOn: 1 } })
      .toArray();
    for (const day of days) {
      expect((await questionOf(String(day._id)))?.askedOn).toEqual(day.askedOn);
    }
  });

  it("refuses an ask past the daily limit, even when asks arrive at once", async () => {
    const member = await addMember(root, org);
    const ask = (at: Date) =>
      serviceAt(() => at).recordAsk(
        as(member),
        { text: fresh(), outcome: "not_answered" },
        { dailyLimit: 3 },
      );
    const day = new Date("2026-04-01T09:00:00Z");
    for (let i = 0; i < 3; i++) await ask(day);
    await expect(ask(day)).rejects.toMatchObject({ code: "rate_limited" });

    for (let round = 0; round < 10; round++) {
      const at = new Date(Date.UTC(2026, 4, 1 + round, 9));
      const results = await settled(Array.from({ length: 10 }, () => ask(at)));
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(3);
      expect(
        results.map(codeOf).filter((code) => code !== "ok" && code !== "rate_limited"),
      ).toEqual([]);
      expect(await serviceAt(() => at).asksToday(as(member))).toBe(3);
      const recorded = await root
        .collection(collections.questionTexts)
        .countDocuments({ askedBy: member.authUserId, askedOn: utcDay(at) });
      expect(recorded).toBe(3);
    }
  });

  it("never tells someone under the limit that they reached it, and counts exactly without one", async () => {
    const member = await addMember(root, org);
    const at = new Date("2026-06-01T09:00:00Z");
    const limited = await settled(
      Array.from({ length: 10 }, () =>
        serviceAt(() => at).recordAsk(
          as(member),
          { text: fresh(), outcome: "not_answered" },
          { dailyLimit: 30 },
        ),
      ),
    );
    expect(limited.map(codeOf).filter((code) => code === "rate_limited")).toEqual([]);
    const other = await addMember(root, org);
    await Promise.all(
      Array.from({ length: 10 }, () =>
        serviceAt(() => at).recordAsk(as(other), { text: fresh(), outcome: "not_answered" }),
      ),
    );
    expect(await serviceAt(() => at).asksToday(as(other))).toBe(10);
  });
});

describe("reading questions", () => {
  it("shows an asker their own questions only, and HR the groups without askers", async () => {
    const member = await addMember(root, org);
    const text = fresh("Is there a cycle to work scheme");
    const { questionId, groupId } = await service.recordAsk(as(member), {
      text,
      outcome: "not_answered",
    });
    const mine = await myQuestions(await capsFor(sessionFor(member.authUserId)));
    expect(mine).toEqual([
      {
        id: questionId,
        text,
        askedOn: utcDay(new Date()),
        outcome: "not_answered",
        answerChanged: false,
        answerGone: false,
      },
    ]);
    const theirs = await myQuestions(await capsFor(sessionFor(colleague.authUserId)));
    expect(theirs.map((question) => question.id)).not.toContain(questionId);

    await expect(
      questionGroups(await capsFor(sessionFor(member.authUserId))),
    ).rejects.toMatchObject({ name: "ReadRefused" });
    const groups = await questionGroups(await capsFor(sessionFor(hr.authUserId)), {
      state: "open",
    });
    const listed = groups.find((group) => group.id === groupId);
    expect(listed).toMatchObject({
      state: "open",
      count: null,
      countBand: "under_5",
      representative: text,
    });
    expect(Object.keys(listed ?? {}).sort()).toEqual(
      ["count", "countBand", "createdOn", "id", "representative", "state", "updatedOn"].sort(),
    );
    expect(JSON.stringify(groups)).not.toContain(member.authUserId);
  });
});

describe("grouping by meaning, off by default", () => {
  it("makes, searches and stores no vector, and groups by the words alone", async () => {
    const embedPassages = vi.fn(fake.embedPassages);
    const watched: Embedder = { ...fake, embedPassages };
    const text = fresh("Is grouping by meaning on");
    const recorded = await service.recordAsk(
      as(employee),
      { text, outcome: "not_answered" },
      { embedder: watched },
    );
    expect(recorded).toMatchObject({ meaning: "off", groupId: expect.any(String) });
    const possible = await service.recordAsk(as(employee), {
      text: fresh("Is grouping by meaning on"),
      outcome: "possible",
      candidateIds: [String(org.newId())],
    });
    const sent = await service.settleAsk(
      as(employee),
      possible.questionId,
      "sent_to_hr",
      undefined,
      {
        embedder: watched,
      },
    );
    expect(sent).toMatchObject({ meaning: "off", groupId: expect.any(String) });
    expect(embedPassages).not.toHaveBeenCalled();
    for (const id of [recorded.questionId, possible.questionId]) {
      expect(
        await root.collection(collections.questionVectors).findOne({ _id: id as never }),
      ).toBeNull();
    }
  });
});

// A vector joins the index a moment after it is stored, so these tests wait for it.
describe("grouping by meaning", { timeout: 120_000 }, () => {
  let topic = 0;
  /** Ten words of their own, and a paraphrase sharing `shared` of them (0.1 per word changed). */
  const wordsOf = (n: number) =>
    [
      "alpha",
      "bravo",
      "charlie",
      "delta",
      "echo",
      "foxtrot",
      "golf",
      "hotel",
      "india",
      "juliet",
    ].map((word) => `${word}${n}`);
  const asked = (n: number, shared = 10) =>
    [...wordsOf(n).slice(0, shared), ...wordsOf(n + 500).slice(shared)].join(" ");
  const newTopic = () => (topic += 1) + 9_000;

  /** Waits until the question's vector is in the vector index, so a later ask can find it. */
  async function searchable(questionId: string, text: string) {
    const client = (await db.as("root")).client;
    const [vector] = await fake.embedPassages([text]);
    await vi.waitFor(
      async () => {
        const hits = await nearestQuestionVectors(client, db.name, {
          vector: vector!,
          model: fake.model,
          now: new Date(),
          maxTimeMS: 5_000,
        });
        expect(hits.map((hit) => hit.questionId)).toContain(questionId);
      },
      { timeout: 60_000, interval: 250 },
    );
  }

  const ask = (member: { authUserId: string }, text: string, embedder: Embedder | null = fake) =>
    meaningService().recordAsk(as(member), { text, outcome: "not_answered" }, { embedder });

  it("joins an open group whose question scores at least the threshold, and opens one below it", async () => {
    const n = newTopic();
    const first = await ask(employee, asked(n));
    expect(first.meaning).toBe("meaning");
    await searchable(first.questionId, asked(n));

    const near = await ask(colleague, asked(n, 9));
    expect(near.groupId).toBe(first.groupId);
    const far = await ask(colleague, asked(n, 7));
    expect(far.groupId).not.toBe(first.groupId);
    expect(await groupOf(String(first.groupId))).toMatchObject({ count: 2, state: "open" });

    // The vector is kept apart, with the words' expiry; the score that decided is kept nowhere.
    const vector = await root
      .collection(collections.questionVectors)
      .findOne({ _id: near.questionId as never });
    expect(Object.keys(vector ?? {}).sort()).toEqual(
      ["_id", "embedding", "embeddingModel", "expiresAt"].sort(),
    );
    expect(vector?.expiresAt).toEqual((await textOf(near.questionId))?.expiresAt);
    expect(Object.keys((await groupOf(String(first.groupId))) ?? {}).sort()).toEqual(
      ["_id", "count", "createdOn", "representativeId", "state", "updatedOn"].sort(),
    );
    expect(Object.keys((await questionOf(near.questionId)) ?? {}).sort()).toEqual(
      ["_id", "askedOn", "groupId", "outcome"].sort(),
    );
  });

  it("lets the same words win over a nearer group by meaning", async () => {
    const n = newTopic();
    // A group for these words, made without the model, so it has no vector to be found by.
    const byWords = await ask(employee, asked(n), null);
    expect(byWords.meaning).toBe("unavailable");
    const other = await ask(colleague, asked(n, 9));
    expect(other.groupId).not.toBe(byWords.groupId);
    await searchable(other.questionId, asked(n, 9));

    const again = await ask(colleague, asked(n));
    expect(again.groupId).toBe(byWords.groupId);
  });

  it("never joins by meaning a question whose words are past their expiry", async () => {
    const n = newTopic();
    // Words kept until two minutes from now, then asked about from a clock three minutes on,
    // before the TTL monitor need have removed them.
    const start = Date.now();
    const keptUntil = start + 2 * 60_000;
    const asked90 = new Date(keptUntil - questionTextRetentionDays * dayMs);
    const first = await meaningService(() => asked90).recordAsk(
      as(employee),
      { text: asked(n), outcome: "not_answered" },
      { embedder: fake },
    );
    await searchable(first.questionId, asked(n));
    const later = await meaningService(() => new Date(start + 3 * 60_000)).recordAsk(
      as(colleague),
      { text: asked(n, 9), outcome: "not_answered" },
      { embedder: fake },
    );
    expect(later.groupId).not.toBe(first.groupId);
  });

  it("never joins a resolved group by meaning", async () => {
    const n = newTopic();
    const first = await ask(employee, asked(n));
    await searchable(first.questionId, asked(n));
    await service.resolveGroup(as(hr), String(first.groupId), {
      reason: "Answered elsewhere",
      requestId: "req-q-meaning",
    });
    const later = await ask(colleague, asked(n, 9));
    expect(later.groupId).not.toBe(first.groupId);
    expect(await groupOf(String(first.groupId))).toMatchObject({ count: 1, state: "resolved" });
  });

  it("groups a question sent to HR by meaning, both joining and joined", async () => {
    const n = newTopic();
    const first = await ask(employee, asked(n));
    await searchable(first.questionId, asked(n));
    const offered = { outcome: "possible" as const, candidateIds: [String(org.newId())] };
    const possible = await meaningService().recordAsk(as(colleague), {
      text: asked(n, 9),
      ...offered,
    });
    const sent = await meaningService().settleAsk(
      as(colleague),
      possible.questionId,
      "sent_to_hr",
      undefined,
      { embedder: fake },
    );
    expect(sent).toEqual({ groupId: first.groupId, meaning: "meaning" });

    // A question sent to HR opens a group a later paraphrase then joins.
    const m = newTopic();
    const lone = await meaningService().recordAsk(as(employee), { text: asked(m), ...offered });
    const opened = await meaningService().settleAsk(
      as(employee),
      lone.questionId,
      "sent_to_hr",
      undefined,
      { embedder: fake },
    );
    expect(opened.groupId).not.toBeNull();
    await searchable(lone.questionId, asked(m));
    expect((await ask(colleague, asked(m, 9))).groupId).toBe(opened.groupId);
  });

  it("never embeds a question that is no longer possible", async () => {
    const embedPassages = vi.fn(fake.embedPassages);
    const watched: Embedder = { ...fake, embedPassages };
    const sendToHr = (questionId: string) =>
      meaningService().settleAsk(as(employee), questionId, "sent_to_hr", undefined, {
        embedder: watched,
      });
    const candidateIds = [String(org.newId())];
    const possible = () =>
      meaningService().recordAsk(as(employee), {
        text: asked(newTopic()),
        outcome: "possible",
        candidateIds,
      });

    // Sent to HR once: embedded once; a second "No" is refused before the model is asked.
    const sent = await possible();
    expect((await sendToHr(sent.questionId)).meaning).toBe("meaning");
    expect(embedPassages).toHaveBeenCalledTimes(1);
    await expect(sendToHr(sent.questionId)).rejects.toMatchObject({ code: "conflict" });
    expect(embedPassages).toHaveBeenCalledTimes(1);

    // Answered by an offered FAQ, or never possible: refused, never embedded.
    const answered = await possible();
    await meaningService().settleAsk(
      as(employee),
      answered.questionId,
      "answered",
      candidateIds[0],
    );
    const unanswered = await meaningService().recordAsk(
      as(employee),
      { text: asked(newTopic()), outcome: "not_answered" },
      { embedder: null },
    );
    for (const questionId of [answered.questionId, unanswered.questionId]) {
      await expect(sendToHr(questionId)).rejects.toMatchObject({ code: "conflict" });
    }
    expect(embedPassages).toHaveBeenCalledTimes(1);
    expect(await questionOf(answered.questionId)).toMatchObject({ outcome: "answered" });
    expect(
      await root
        .collection(collections.questionVectors)
        .countDocuments({ _id: { $in: [answered.questionId, unanswered.questionId] as never[] } }),
    ).toBe(0);
  });

  it("records a question by its words when the model fails, logging no words or vector", async () => {
    const n = newTopic();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failing: Embedder = {
        ...fake,
        embedPassages: async () => {
          throw new RangeError(`no vector for ${asked(n)}`);
        },
      };
      const broken: Embedder = { ...fake, embedPassages: async () => [[0.5]] };
      for (const embedder of [failing, broken]) {
        const recorded = await ask(employee, asked(n), embedder);
        expect(recorded.meaning).toBe("unavailable");
        expect(recorded.groupId).not.toBeNull();
        expect(
          await root
            .collection(collections.questionVectors)
            .findOne({ _id: recorded.questionId as never }),
        ).toBeNull();
      }
      const logged = JSON.stringify(errors.mock.calls);
      expect(errors).toHaveBeenCalledTimes(2);
      expect(logged).toContain("RangeError");
      expect(logged).toContain("TypeError");
      expect(logged).not.toContain(`alpha${n}`);
    } finally {
      errors.mockRestore();
    }
  });

  it("groups by words alone with a model that is not the threshold's", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const recorded = await ask(
        employee,
        asked(newTopic()),
        createFakeEmbedder({ model: "another" }),
      );
      expect(recorded).toMatchObject({ meaning: "unavailable", groupId: expect.any(String) });
    } finally {
      errors.mockRestore();
    }
  });

  it("groups by words alone when the model is stuck, for an ask and a question sent to HR", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const stuck: Embedder = { ...fake, embedPassages: () => new Promise(() => {}) };
      const quick = createQuestionService({
        client: questionsDb.client,
        database: db.name,
        grouping: { model: fake.model, joinThreshold },
        meaningTimeLimitMs: 200,
      });
      const started = Date.now();
      const recorded = await quick.recordAsk(
        as(employee),
        { text: asked(newTopic()), outcome: "not_answered" },
        { embedder: stuck },
      );
      expect(recorded).toMatchObject({ meaning: "unavailable", groupId: expect.any(String) });

      const possible = await quick.recordAsk(as(employee), {
        text: asked(newTopic()),
        outcome: "possible",
        candidateIds: [String(org.newId())],
      });
      const sent = await quick.settleAsk(
        as(employee),
        possible.questionId,
        "sent_to_hr",
        undefined,
        {
          embedder: stuck,
        },
      );
      expect(sent).toMatchObject({ meaning: "unavailable", groupId: expect.any(String) });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(JSON.stringify(errors.mock.calls)).toContain("MeaningTimeLimit");
    } finally {
      errors.mockRestore();
    }
  });

  it("puts ten paraphrases asked at once into groups whose counts add up to ten", async () => {
    const n = newTopic();
    const members = await Promise.all(Array.from({ length: 10 }, () => addMember(root, org)));
    const results = await settled(members.map((member, i) => ask(member, asked(n, 9 + (i % 2)))));
    expect(results.map(codeOf).filter((code) => code !== "ok")).toEqual([]);
    const groupIds = new Set(
      results.map(
        (result) => (result as PromiseFulfilledResult<{ groupId: string }>).value.groupId,
      ),
    );
    let total = 0;
    for (const id of groupIds) total += Number((await groupOf(id))?.count);
    expect(total).toBe(10);
  });
});

describe("small groups", () => {
  it("shows a count of five or more, and only 'under 5' below it", async () => {
    const day = utcDay(new Date());
    const sized = new Map<string, number>();
    for (const count of [1, 4, 5, 6]) {
      const id = randomUUID();
      sized.set(id, count);
      await root.collection<Document>(collections.questionGroups).insertOne({
        _id: id as never,
        state: "open",
        count,
        representativeId: randomUUID(),
        createdOn: day,
        updatedOn: new Date(Date.now() + 60_000),
      });
    }
    expect(smallCellMinimum).toBe(5);
    const groups = await questionGroups(await capsFor(sessionFor(hr.authUserId)), {
      state: "open",
    });
    for (const [id, count] of sized) {
      const listed = groups.find((group) => group.id === id);
      expect(listed).toMatchObject(
        count >= 5 ? { count, countBand: "5_or_more" } : { count: null, countBand: "under_5" },
      );
    }
  });
});

describe("one question group by its id", () => {
  it("finds a group past the list's limit, in any state, with the same banding", async () => {
    const caps = await capsFor(sessionFor(hr.authUserId));
    const at = new Date(Date.now() - 365 * 86_400_000);
    const far = randomUUID();
    const small = randomUUID();
    // Newer groups fill the list, so both of these fall past its limit; they go afterwards, so
    // no later test's group is pushed off the list.
    const fillers = Array.from({ length: 201 }, () => randomUUID());
    onTestFinished(async () => {
      await root
        .collection<Document>(collections.questionGroups)
        .deleteMany({ _id: { $in: [...fillers, far, small] as never[] } });
    });
    await root.collection<Document>(collections.questionGroups).insertMany([
      ...fillers.map((fillerId) => ({
        _id: fillerId as never,
        state: "open",
        count: 5,
        representativeId: randomUUID(),
        createdOn: new Date(),
        updatedOn: new Date(Date.now() + 120_000),
      })),
      {
        _id: far as never,
        state: "resolved",
        count: 7,
        representativeId: randomUUID(),
        createdOn: at,
        updatedOn: at,
        resolvedAt: at,
        resolvedBy: randomUUID(),
      },
      {
        _id: small as never,
        state: "open",
        count: 3,
        representativeId: randomUUID(),
        createdOn: at,
        updatedOn: at,
      },
    ]);
    const listed = (await questionGroups(caps)).map((group) => group.id);
    expect(listed).not.toContain(far);
    expect(listed).not.toContain(small);

    expect(await questionGroups(caps, { id: far })).toEqual([
      expect.objectContaining({ id: far, state: "resolved", count: 7, countBand: "5_or_more" }),
    ]);
    expect(await questionGroups(caps, { id: small })).toEqual([
      expect.objectContaining({ id: small, state: "open", count: null, countBand: "under_5" }),
    ]);
    expect(await questionGroups(caps, { id: far, state: "open" })).toEqual([]);
  });

  it("reads nothing for an id that isn't a group's, and refuses a member", async () => {
    const caps = await capsFor(sessionFor(hr.authUserId));
    // A group exists, so a filter that matched everything would return it.
    const present = randomUUID();
    const at = new Date();
    await root.collection<Document>(collections.questionGroups).insertOne({
      _id: present as never,
      state: "open",
      count: 5,
      representativeId: randomUUID(),
      createdOn: at,
      updatedOn: at,
    });
    onTestFinished(async () => {
      await root
        .collection<Document>(collections.questionGroups)
        .deleteOne({ _id: present as never });
    });
    expect(await questionGroups(caps, { id: present })).toHaveLength(1);
    for (const id of ["", "not-a-group", { $ne: "" } as never, randomUUID()]) {
      expect(await questionGroups(caps, { id })).toEqual([]);
    }
    await expect(
      questionGroups(await capsFor(sessionFor(employee.authUserId)), { id: randomUUID() }),
    ).rejects.toMatchObject({ name: "ReadRefused" });
  });
});

describe("after 90 days", () => {
  type TtlSetting = "ttlMonitorEnabled" | "ttlMonitorSleepSecs";
  const admin = async () => (await db.as("root")).client.db("admin");
  /** Sets one of the server's TTL monitor settings. */
  const setTtl = async (name: TtlSetting, value: boolean | number) =>
    (await admin()).command({ setParameter: 1, [name]: value });
  /** The server's TTL monitor settings as they are now. */
  const ttlSettings = async () =>
    (await admin()).command({ getParameter: 1, ttlMonitorEnabled: 1, ttlMonitorSleepSecs: 1 });

  it("keeps only the anonymous question and the count; the words, asker and key are gone", async () => {
    const previous = await ttlSettings();
    try {
      // The words below are written already expired. A pass deleting them before they are checked
      // would fail the checks, so the monitor is off until it is time for them to go.
      await setTtl("ttlMonitorEnabled", false);
      await setTtl("ttlMonitorSleepSecs", 1);
      const old = new Date(Date.now() - (questionTextRetentionDays + 1) * dayMs);
      const text = fresh("Who approves overtime");
      const { questionId, groupId, meaning } = await meaningService(() => old).recordAsk(
        as(employee),
        { text, outcome: "not_answered" },
        { embedder: fake },
      );
      expect(meaning).toBe("meaning");
      const vectorOf = (id: string) =>
        root.collection(collections.questionVectors).findOne({ _id: id as never });
      expect(await vectorOf(questionId)).toMatchObject({
        expiresAt: (await textOf(questionId))?.expiresAt,
      });
      // A group whose representative's words have expired, while a newer member's are kept.
      const keptGroup = randomUUID();
      const [representative, member] = [randomUUID(), randomUUID()];
      await root.collection<Document>(collections.questionGroups).insertOne({
        _id: keptGroup as never,
        state: "open",
        count: 2,
        representativeId: representative,
        createdOn: utcDay(old),
        updatedOn: utcDay(new Date()),
      });
      for (const [id, expiresAt, words] of [
        [representative, new Date(Date.now() - dayMs), "Old words"],
        [member, new Date(Date.now() + dayMs), "Newer words"],
      ] as const) {
        await root.collection<Document>(collections.questions).insertOne({
          _id: id as never,
          askedOn: utcDay(old),
          outcome: "not_answered",
          groupId: keptGroup,
        });
        await root.collection<Document>(collections.questionTexts).insertOne({
          _id: id as never,
          askedBy: colleague.authUserId,
          text: words,
          askedOn: utcDay(old),
          expiresAt,
        });
      }

      await setTtl("ttlMonitorEnabled", true);
      await vi.waitFor(
        async () => {
          expect(await textOf(questionId)).toBeNull();
          expect(await textOf(representative)).toBeNull();
          // The vector goes with the words: none outlives the words it was made from.
          expect(await vectorOf(questionId)).toBeNull();
          expect(
            await root.collection(collections.openKeys).findOne({ _id: openKeyOf(text) as never }),
          ).toBeNull();
        },
        { timeout: 90_000, interval: 500 },
      );

      const question = await questionOf(questionId);
      expect(Object.keys(question ?? {}).sort()).toEqual(["_id", "askedOn", "groupId", "outcome"]);
      expect(question?.askedOn).toEqual(utcDay(old));
      expect(await groupOf(String(groupId))).toMatchObject({ count: 1, state: "open" });
      expect(await textOf(member)).toMatchObject({ text: "Newer words" });

      const groups = await questionGroups(await capsFor(sessionFor(hr.authUserId)));
      const byId = new Map(groups.map((group) => [group.id, group.representative]));
      expect(byId.get(String(groupId))).toBeNull();
      expect(byId.get(keptGroup)).toBe("Newer words");
      const mine = await myQuestions(await capsFor(sessionFor(employee.authUserId)));
      expect(mine.map((entry) => entry.id)).not.toContain(questionId);

      // The same words now open a new group, and the expired question can no longer be settled.
      const again = await service.recordAsk(as(colleague), { text, outcome: "not_answered" });
      expect(again.groupId).not.toBe(groupId);
      await expect(service.settleAsk(as(employee), questionId, "sent_to_hr")).rejects.toMatchObject(
        {
          code: "not_found",
        },
      );
    } finally {
      // Each setting is restored even when restoring the other fails.
      const restored = await Promise.allSettled(
        (["ttlMonitorEnabled", "ttlMonitorSleepSecs"] as const).map((name) =>
          setTtl(name, previous[name]),
        ),
      );
      const failed = restored.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    }
  }, 120_000);
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
