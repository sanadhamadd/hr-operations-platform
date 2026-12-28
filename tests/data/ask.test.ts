import http from "node:http";
import https from "node:https";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { buildAnswer } from "@/lib/data/access/answers";
import { match, type MatchSettings } from "@/lib/data/access/matching";
import {
  askLimitFrom,
  askMatchCap,
  askMatchCapFrom,
  defaultAskLimit,
  runAsk,
  runHelpful,
  runSettle,
  settleModelWaitMs,
  type AskDependencies,
} from "@/lib/data/internal/ask-runner";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { createFakeEmbedder, type Embedder } from "@/lib/data/internal/embeddings";
import { createIndexer, type Indexer } from "@/lib/data/internal/indexer/indexer";
import { chunkVectorIndexName } from "@/lib/data/internal/migrations/0016-chunk-vector-index";
import type { Capabilities } from "@/lib/data/internal/policy";
import {
  createContentService,
  type ContentService,
  type FaqInput,
} from "@/lib/data/internal/privileged/content-service";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import {
  createQuestionService,
  QuestionServiceError,
  type QuestionService,
} from "@/lib/data/internal/privileged/question-service";
import { bands } from "@/lib/matching/bands";
import { grouping } from "@/lib/matching/grouping";
import { guards } from "@/lib/matching/guards";

import {
  addMember,
  addOrg,
  capsFor,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./access/fixtures";
import type { TestDatabase } from "./support";

// The access modules are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

// The FAQ reads, with a switch to make some ids unreadable, as when an FAQ moves out of the
// asker's audiences between the match and the read.
const unreadable = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/data/access/faqs", async (original) => {
  const actual = await original<typeof import("@/lib/data/access/faqs")>();
  return {
    ...actual,
    getFaq: (caps: Capabilities, id: string) =>
      unreadable.has(id) ? Promise.resolve(null) : actual.getFaq(caps, id),
  };
});

// Answers as built, watched: a settle refused before it builds anything makes no call here.
vi.mock("@/lib/data/access/answers", async (original) => {
  const actual = await original<typeof import("@/lib/data/access/answers")>();
  return { ...actual, buildAnswer: vi.fn(actual.buildAnswer) };
});

/*
 * The ask box's steps against the real container, with the model-free embedder: a phrasing asked
 * word for word scores 1, and a question sharing no word with a chunk scores 0.5. The bands here
 * are the test's own; the frozen ones are refused with this embedder.
 */

const fake = createFakeEmbedder({ model: "fake-ask" });
const settings: MatchSettings = { bands: { model: fake.model, high: 0.95, possible: 0.8 }, guards };
const openBand: MatchSettings = { ...settings, bands: { ...settings.bands, high: null } };

let db: TestDatabase;
let root: Db;
let org: Org;
let content: ContentService;
let questions: QuestionService;
let indexer: Indexer;
let writer: ReturnType<typeof actingUser>;
const viewers = {} as Record<"employee" | "colleague" | "manager", Capabilities>;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const contentAdmin = await db.as("contentAdmin");
  content = createContentService({ client: contentAdmin.client, database: db.name });
  const questionsDb = await db.as("questions");
  // Grouping by meaning with the fake model: a join needs nearly the same words.
  questions = createQuestionService({
    client: questionsDb.client,
    database: db.name,
    grouping: { model: fake.model, joinThreshold: 0.9 },
  });
  const indexerDb = await db.as("indexer");
  indexer = createIndexer({ client: indexerDb.client, database: db.name, embedder: fake });
  org = await addOrg(root);
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  writer = actingUser({ userId: hr.authUserId });
  const manager = await addMember(root, org, { role: "manager" });
  const employee = await addMember(root, org, {}, { managerId: manager.person._id });
  const colleague = await addMember(root, org, {}, { managerId: manager.person._id });
  viewers.employee = await capsFor(sessionFor(employee.authUserId));
  viewers.colleague = await capsFor(sessionFor(colleague.authUserId));
  viewers.manager = await capsFor(sessionFor(manager.authUserId));
});

afterAll(async () => {
  await db?.drop();
});

afterEach(() => {
  unreadable.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let sequence = 0;
const requestId = () => `req-ask-${++sequence}`;
const oid = (id: string) => {
  const ObjectIdClass = (org.newId() as object).constructor as new (hex: string) => unknown;
  return new ObjectIdClass(id) as never;
};
/** The acting user the question service takes for a viewer. */
const actingOf = (caps: Capabilities) => actingUser({ userId: caps.authUserId });
const questionOf = (id: string) =>
  root.collection<Document>(collections.questions).findOne({ _id: id as never });

/** An FAQ asked as `phrasing`, built and embedded, once vector search can find it. */
async function embeddedFaq(phrasing: string, change: Partial<FaqInput> = {}) {
  const { faqId } = await content.createFaq(
    writer,
    {
      question: `About ${phrasing.split(" ")[0]}?`,
      answer: "See the handbook.",
      audiences: ["all"],
      phrasings: [phrasing],
      linkedSections: [],
      ...change,
    },
    { requestId: requestId() },
  );
  await embedded("faq", faqId);
  return faqId;
}

/** How many chunks the readiness search may return; the file stays well under it. */
const searchReach = 1_000;

/**
 * Builds and embeds a source's chunks, and waits until vector search can find every one of them.
 *
 * The indexer writes each chunk's vector with its own update, and the search index catches up with
 * those writes over time, so one chunk being searchable says nothing about the others: an FAQ's
 * answer chunk can be found while its phrasing chunk, the one an ask matches, is not yet. The wait
 * compares the chunks the database holds with a vector against those an exact search returns, by id.
 */
async function embedded(kind: "faq" | "policy", sourceId: string) {
  await indexer.rebuild(kind, oid(sourceId));
  await indexer.embed({ sourceId: oid(sourceId) });
  const chunks = root.collection(collections.knowledgeChunks);
  const wanted = (
    await chunks
      .find({ sourceId: oid(sourceId), embeddingModel: fake.model }, { projection: { _id: 1 } })
      .toArray()
  )
    .map((chunk) => String(chunk._id))
    .sort();
  expect(wanted.length).toBeGreaterThan(0);
  // Every chunk must be within the search's reach, or the comparison below could never hold.
  expect(await chunks.countDocuments({ embeddingModel: fake.model })).toBeLessThanOrEqual(
    searchReach,
  );
  await vi.waitFor(
    async () => {
      const found = await chunks
        .aggregate([
          {
            $vectorSearch: {
              index: chunkVectorIndexName,
              path: "embedding",
              queryVector: await fake.embedQuery("anything"),
              // An exact search scores every chunk, so whether a chunk is returned depends only on
              // whether the index holds it, never on an approximate search's recall.
              exact: true,
              limit: searchReach,
              filter: { embeddingModel: { $eq: fake.model } },
            },
          },
          { $match: { sourceId: oid(sourceId) } },
          { $project: { _id: 1 } },
        ])
        .toArray();
      expect(found.map((chunk) => String(chunk._id)).sort()).toEqual(wanted);
    },
    { timeout: 60_000, interval: 250 },
  );
}

/** A published policy with one section; its id and the section's, to link an FAQ to. */
async function publishedSection(body: string, heading = "Hours") {
  const { policyId } = await content.createPolicy(writer, {
    slug: `ask-policy-${++sequence}`,
    title: "Site rules",
  });
  const { sectionIds, version } = await content.saveDraft(writer, policyId, 1, {
    title: "Site rules",
    sections: [{ heading, body }],
  });
  const { versionId } = await content.publish(writer, policyId, version, "First");
  return { policyId, sectionId: sectionIds[0]!, versionId };
}

/**
 * A published policy with one section, embedded, so a question asking its heading and body word
 * for word finds it; with the policy's version, to publish it again.
 */
async function embeddedSection(heading: string, body: string) {
  const section = await publishedSection(body, heading);
  await embedded("policy", section.policyId);
  return section;
}

/** Publishes the policy again with its one section's body changed, or with a new section. */
async function republish(policyId: string, section: { sectionId?: string; body: string }) {
  const current = await root
    .collection<Document>(collections.policies)
    .findOne({ _id: oid(policyId) }, { projection: { version: 1 } });
  const { version } = await content.saveDraft(writer, policyId, Number(current!.version), {
    title: "Site rules",
    sections: [{ ...section, heading: "Hours" }],
  });
  return content.publish(writer, policyId, version, "Next");
}

/** The steps' dependencies, with the question service's record spied. */
function dependencies(change: Partial<AskDependencies> = {}) {
  const recordAsk = vi.fn(questions.recordAsk);
  const embedder = vi.fn(async (): Promise<Embedder | null> => fake);
  const deps: AskDependencies = {
    embedder,
    settings,
    questions: () => ({ asksToday: questions.asksToday, recordAsk }),
    dailyLimit: 1_000,
    ...change,
  };
  return { deps, recordAsk, embedder };
}

const faqKeys = ["answer", "id", "question", "underReview", "version"];

describe("an ask", () => {
  it("answers a confident match, and records it with that FAQ and its citation", async () => {
    const faqId = await embeddedFaq("wombat burrow parking permit renewal");
    const { deps, recordAsk } = dependencies();
    const result = await runAsk(viewers.employee, "wombat  burrow parking permit renewal", deps);
    expect(result).toEqual({
      kind: "answered",
      questionId: expect.any(String),
      answer: {
        faq: {
          id: faqId,
          version: 1,
          question: "About wombat?",
          answer: "See the handbook.",
          underReview: false,
        },
        // The FAQ links no form.
        form: null,
        passages: [],
        citations: [{ kind: "faq", id: faqId, version: 1 }],
      },
    });
    if (result.kind !== "answered") throw new Error(`Expected answered, got ${result.kind}.`);
    expect(Object.keys(result.answer).sort()).toEqual(["citations", "faq", "form", "passages"]);
    expect(Object.keys(result.answer.faq).sort()).toEqual(faqKeys);
    expect(recordAsk).toHaveBeenCalledOnce();
    expect(recordAsk.mock.calls[0]![1]).toEqual({
      text: "wombat burrow parking permit renewal",
      outcome: "answered",
      faqId,
      citations: [{ kind: "faq", id: faqId, version: 1 }],
    });
    expect((await questionOf(result.questionId))?.outcome).toBe("answered");
    // The same model groups an unanswered question by meaning.
    expect(recordAsk.mock.calls[0]![2]).toEqual({ dailyLimit: 1_000, embedder: fake });
  });

  it("answers with the linked section's current published text, recording what it cited", async () => {
    const section = await publishedSection("Visitors sign in at reception.");
    const faqId = await embeddedFaq("quokka visitor badge signin", {
      linkedSections: [{ policyId: section.policyId, sectionId: section.sectionId }],
    });
    const { deps, recordAsk } = dependencies();
    const result = await runAsk(viewers.employee, "quokka visitor badge signin", deps);
    if (result.kind !== "answered") throw new Error(`Expected answered, got ${result.kind}.`);
    expect(result.answer.passages).toEqual([
      {
        ...section,
        slug: expect.stringMatching(/^ask-policy-/),
        title: "Site rules",
        heading: "Hours",
        body: "Visitors sign in at reception.",
      },
    ]);
    expect(result.answer.citations).toEqual([
      { kind: "faq", id: faqId, version: 1 },
      { kind: "policy_section", ...section },
    ]);
    expect(recordAsk.mock.calls[0]![1]).toEqual({
      text: "quokka visitor badge signin",
      outcome: "answered",
      faqId,
      citations: result.answer.citations,
    });
  });

  it("offers the possible FAQs, records exactly the ids the match gave, and settles a choice", async () => {
    const first = await embeddedFaq("platypus pond lunch voucher");
    const second = await embeddedFaq("platypus pond lunch voucher claims");
    const question = "platypus pond lunch voucher";
    const matched = await match(viewers.employee, question, fake, openBand);
    const { deps, recordAsk } = dependencies({ settings: openBand });
    const result = await runAsk(viewers.employee, question, deps);
    if (result.kind !== "possible") throw new Error(`Expected possible, got ${result.kind}.`);

    const offered = matched.candidates.map((candidate) => candidate.faqId);
    expect(offered).toEqual(expect.arrayContaining([first, second]));
    expect(result.answers.map((answer) => answer.faq.id)).toEqual(offered);
    expect(recordAsk.mock.calls[0]![1]).toEqual({
      text: question,
      outcome: "possible",
      candidateIds: offered,
    });
    expect((await questionOf(result.questionId))?.outcome).toBe("possible");

    const settle = { questions: () => questions };
    expect(
      await runSettle(
        viewers.employee,
        { questionId: result.questionId, choice: "answered", faqId: offered[1] },
        settle,
      ),
    ).toEqual({ kind: "settled", choice: "answered" });
    const stored = await questionOf(result.questionId);
    expect(stored?.outcome).toBe("answered");
    expect(String(stored?.faqId)).toBe(offered[1]);
  });

  it("sends a possible match to HR when the asker says none answered it", async () => {
    await embeddedFaq("echidna library return desk");
    const { deps } = dependencies({ settings: openBand });
    const result = await runAsk(viewers.employee, "echidna library return desk", deps);
    if (result.kind !== "possible") throw new Error(`Expected possible, got ${result.kind}.`);
    expect(
      await runSettle(
        viewers.employee,
        { questionId: result.questionId, choice: "sent_to_hr" },
        { questions: () => questions },
      ),
    ).toEqual({ kind: "settled", choice: "sent_to_hr" });
    const stored = await questionOf(result.questionId);
    expect(stored?.outcome).toBe("sent_to_hr");
    expect(stored?.groupId).toEqual(expect.any(String));
  });

  it("sends a question to HR by its words when the model does not load in time", async () => {
    await embeddedFaq("platypus canteen opening hours");
    const { deps } = dependencies({ settings: openBand });
    const result = await runAsk(viewers.employee, "platypus canteen opening hours", deps);
    if (result.kind !== "possible") throw new Error(`Expected possible, got ${result.kind}.`);
    const started = Date.now();
    expect(
      await runSettle(
        viewers.employee,
        { questionId: result.questionId, choice: "sent_to_hr" },
        {
          questions: () => questions,
          embedder: () => new Promise(() => {}),
          // As the service here groups by meaning, the settle waits for the model.
          grouping: { model: fake.model, joinThreshold: 0.9 },
        },
      ),
    ).toEqual({ kind: "settled", choice: "sent_to_hr" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(settleModelWaitMs - 50);
    expect(Date.now() - started).toBeLessThan(settleModelWaitMs + 3_000);
    expect((await questionOf(result.questionId))?.groupId).toEqual(expect.any(String));
  });

  it("never waits for the model on a settle while grouping by meaning is off", async () => {
    await embeddedFaq("wombat printer toner request");
    const { deps } = dependencies({ settings: openBand });
    const result = await runAsk(viewers.employee, "wombat printer toner request", deps);
    if (result.kind !== "possible") throw new Error(`Expected possible, got ${result.kind}.`);
    const embedder = vi.fn(() => new Promise<Embedder | null>(() => {}));
    const started = Date.now();
    expect(
      await runSettle(
        viewers.employee,
        { questionId: result.questionId, choice: "sent_to_hr" },
        {
          questions: () => questions,
          embedder,
          grouping: { model: fake.model, joinThreshold: null },
        },
      ),
    ).toEqual({ kind: "settled", choice: "sent_to_hr" });
    expect(embedder).not.toHaveBeenCalled();
    expect(Date.now() - started).toBeLessThan(settleModelWaitMs);
    const stored = await questionOf(result.questionId);
    expect(stored?.outcome).toBe("sent_to_hr");
    expect(stored?.groupId).toEqual(expect.any(String));
  });

  it("sends a question nothing answers to HR, with no FAQ, as out of scope", async () => {
    const { deps, recordAsk } = dependencies();
    expect(await runAsk(viewers.employee, "xylophone glacier tuition", deps)).toEqual({
      kind: "out_of_scope",
    });
    expect(recordAsk.mock.calls[0]![1]).toEqual({
      text: "xylophone glacier tuition",
      outcome: "not_answered",
    });
  });
});

describe("a question no FAQ answers", () => {
  it("shows the related policy sections and asks to clarify, recorded as not answered", async () => {
    const section = await embeddedSection("Lyrebird", "studio booking needs two days notice");
    const { deps, recordAsk } = dependencies();
    const question = "Lyrebird studio booking needs two days notice";
    const result = await runAsk(viewers.employee, question, deps);
    if (result.kind !== "clarify") throw new Error(`Expected clarify, got ${result.kind}.`);
    expect(result.passages).toEqual([
      {
        ...section,
        slug: expect.stringMatching(/^ask-policy-/),
        title: "Site rules",
        heading: "Lyrebird",
        body: "studio booking needs two days notice",
      },
    ]);
    expect(Object.keys(result).sort()).toEqual(["kind", "passages"]);
    expect(recordAsk.mock.calls[0]![1]).toEqual({ text: question, outcome: "not_answered" });
  });

  it("never shows a section its policy's current published version no longer has", async () => {
    const section = await embeddedSection("Magpie", "courtyard bins emptied every friday");
    await republish(section.policyId, { body: "Something else entirely." });
    const { deps } = dependencies();
    const result = await runAsk(
      viewers.employee,
      "Magpie courtyard bins emptied every friday",
      deps,
    );
    expect(result).toEqual({ kind: "out_of_scope" });
  });

  it("leaves no trace of an FAQ only another audience reads", async () => {
    const hiddenQuestion = "Galah boardroom catering budget?";
    const hiddenAnswer = "Managers spend up to four hundred.";
    const hiddenId = await embeddedFaq("galah boardroom catering budget", {
      question: hiddenQuestion,
      answer: hiddenAnswer,
      audiences: ["managers"],
    });
    const logged = [
      vi.spyOn(console, "error"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "log"),
      vi.spyOn(console, "info"),
    ];
    const { deps, recordAsk } = dependencies({ settings: openBand });
    const result = await runAsk(viewers.employee, "galah boardroom catering budget", deps);
    expect(["clarify", "out_of_scope"]).toContain(result.kind);
    const traces = JSON.stringify([
      result,
      recordAsk.mock.calls,
      ...logged.map((spy) => spy.mock.calls),
    ]);
    for (const secret of [hiddenId, hiddenQuestion, hiddenAnswer]) {
      expect(traces).not.toContain(secret);
    }
    expect(recordAsk.mock.calls[0]![1]).toEqual({
      text: "galah boardroom catering budget",
      outcome: "not_answered",
    });
    // A manager may read it, so the same question finds it.
    const forManager = await runAsk(viewers.manager, "galah boardroom catering budget", deps);
    expect(forManager.kind === "possible" ? forManager.answers.map((a) => a.faq.id) : []).toContain(
      hiddenId,
    );
  });

  it("keeps the limit and busy rules for a question no FAQ answers", async () => {
    const { deps } = dependencies({ dailyLimit: 1 });
    const fresh = await addMember(root, org, {});
    const caps = await capsFor(sessionFor(fresh.authUserId));
    expect((await runAsk(caps, "cockatoo elevator pass", deps)).kind).toBe("out_of_scope");
    expect(await runAsk(caps, "cockatoo elevator pass again", deps)).toEqual({
      kind: "limit",
      limit: 1,
    });
  });
});

describe("an answer HR is reviewing", () => {
  it("is still shown, flagged, until HR confirms the FAQ", async () => {
    const section = await publishedSection("Lorikeet bay opens at eight.");
    const faqId = await embeddedFaq("lorikeet bay opening time", {
      linkedSections: [{ policyId: section.policyId, sectionId: section.sectionId }],
    });
    const shownFor = async () => {
      const result = await runAsk(
        viewers.employee,
        "lorikeet bay opening time",
        dependencies().deps,
      );
      if (result.kind === "answered") return [result.answer];
      if (result.kind === "possible") return result.answers;
      throw new Error(`Expected an answer, got ${result.kind}.`);
    };
    expect((await shownFor()).find((answer) => answer.faq.id === faqId)?.faq.underReview).toBe(
      false,
    );

    await republish(section.policyId, { sectionId: section.sectionId, body: "It opens at nine." });
    const flagged = (await shownFor()).find((answer) => answer.faq.id === faqId)!;
    expect(flagged.faq.underReview).toBe(true);
    expect(flagged.passages.map((passage) => passage.body)).toEqual(["It opens at nine."]);

    await content.confirmFaq(writer, faqId, flagged.faq.version, { requestId: requestId() });
    expect((await shownFor()).find((answer) => answer.faq.id === faqId)?.faq.underReview).toBe(
      false,
    );
  });
});

describe("what an asker may see and record", () => {
  it("never offers or records an FAQ outside the asker's audiences", async () => {
    const managersOnly = await embeddedFaq("bandicoot fleet car keys", { audiences: ["managers"] });
    const everyone = await embeddedFaq("bandicoot fleet car keys booking");
    const { deps, recordAsk } = dependencies({ settings: openBand });
    const result = await runAsk(viewers.employee, "bandicoot fleet car keys", deps);
    const shown = result.kind === "possible" ? result.answers.map((answer) => answer.faq.id) : [];
    expect(shown).toContain(everyone);
    expect(shown).not.toContain(managersOnly);
    expect(JSON.stringify(recordAsk.mock.calls)).not.toContain(managersOnly);

    const forManager = await runAsk(viewers.manager, "bandicoot fleet car keys", deps);
    expect(
      forManager.kind === "possible" ? forManager.answers.map((answer) => answer.faq.id) : [],
    ).toContain(managersOnly);
  });

  it("drops a candidate the asker can no longer read, and records without it", async () => {
    const kept = await embeddedFaq("numbat canteen allergy list");
    const gone = await embeddedFaq("numbat canteen allergy list update");
    unreadable.add(gone);
    const { deps, recordAsk } = dependencies({ settings: openBand });
    const result = await runAsk(viewers.employee, "numbat canteen allergy list", deps);
    if (result.kind !== "possible") throw new Error(`Expected possible, got ${result.kind}.`);
    expect(result.answers.map((answer) => answer.faq.id)).toEqual([kept]);
    expect(recordAsk.mock.calls[0]![1]).toMatchObject({ candidateIds: [kept] });
  });

  it("shows an answered FAQ that no longer reads as out of scope, recorded as not answered", async () => {
    const faqId = await embeddedFaq("dingo shuttle timetable change");
    unreadable.add(faqId);
    const { deps, recordAsk } = dependencies();
    expect(await runAsk(viewers.employee, "dingo shuttle timetable change", deps)).toEqual({
      kind: "out_of_scope",
    });
    expect(recordAsk.mock.calls[0]![1]).toEqual({
      text: "dingo shuttle timetable change",
      outcome: "not_answered",
    });
  });

  it("refuses a settle with an FAQ that was not offered, or by another member", async () => {
    const offered = await embeddedFaq("koala stairwell fire drill");
    const other = await embeddedFaq("koala stairwell fire drill wardens", {
      audiences: ["managers"],
    });
    const { deps } = dependencies({ settings: openBand });
    const result = await runAsk(viewers.employee, "koala stairwell fire drill", deps);
    if (result.kind !== "possible") throw new Error(`Expected possible, got ${result.kind}.`);
    expect(result.answers.map((answer) => answer.faq.id)).toEqual([offered]);
    const settle = { questions: () => questions };
    const choose = (caps: Capabilities, faqId: string) =>
      runSettle(caps, { questionId: result.questionId, choice: "answered", faqId }, settle);

    expect(await choose(viewers.employee, other)).toEqual({ kind: "refused" });
    expect(await choose(viewers.colleague, offered)).toEqual({ kind: "refused" });
    expect(
      await runSettle(
        viewers.employee,
        { questionId: result.questionId, choice: "answered" },
        settle,
      ),
    ).toEqual({ kind: "refused" });
    const stored = await questionOf(result.questionId);
    expect(stored?.outcome).toBe("possible");
    expect(stored?.faqId).toBeUndefined();
  });
});

/** What the question store keeps of a record's citations, ids as strings. */
const storedCitations = async (questionId: string) =>
  ((await questionOf(questionId))?.citations as Document[] | undefined)?.map((citation) =>
    Object.fromEntries(Object.entries(citation).map(([key, value]) => [key, String(value)])),
  );

describe("what a question record cites", () => {
  it("keeps the cited FAQ version and policy version of an answered ask", async () => {
    const section = await publishedSection("Lockers are emptied on Fridays.");
    const faqId = await embeddedFaq("wallaby locker clearout friday", {
      linkedSections: [{ policyId: section.policyId, sectionId: section.sectionId }],
    });
    const { deps } = dependencies();
    const result = await runAsk(viewers.employee, "wallaby locker clearout friday", deps);
    if (result.kind !== "answered") throw new Error(`Expected answered, got ${result.kind}.`);
    expect(await storedCitations(result.questionId)).toEqual([
      { kind: "faq", faqId, version: "1" },
      { kind: "policy_section", ...section },
    ]);
  });

  it("keeps the chosen FAQ's citations, built again on the server, when a possible match is settled", async () => {
    const section = await publishedSection("Bikes go in the basement rack.");
    const linked = {
      linkedSections: [{ policyId: section.policyId, sectionId: section.sectionId }],
    };
    const first = await embeddedFaq("possum bicycle rack basement", linked);
    await embeddedFaq("possum bicycle rack basement keys");
    const { deps } = dependencies({ settings: openBand });
    const result = await runAsk(viewers.employee, "possum bicycle rack basement", deps);
    if (result.kind !== "possible") throw new Error(`Expected possible, got ${result.kind}.`);
    expect(await storedCitations(result.questionId)).toBeUndefined();

    const settleAsk = vi.fn(questions.settleAsk);
    // Whatever else the browser sends, only the question, the choice and the FAQ are read.
    const forged = [
      { kind: "faq", id: first, version: 9 },
      { kind: "policy_section", ...section, versionId: "0123456789abcdef01234567" },
    ];
    expect(
      await runSettle(
        viewers.employee,
        {
          questionId: result.questionId,
          choice: "answered",
          faqId: first,
          citations: forged,
        } as never,
        { questions: () => ({ settleAsk, offeredFaqIds: questions.offeredFaqIds }) },
      ),
    ).toEqual({ kind: "settled", choice: "answered" });
    const built = result.answers.find((answer) => answer.faq.id === first)!.citations;
    expect(settleAsk.mock.calls[0]![4]).toEqual({ embedder: null, citations: built });
    expect(await storedCitations(result.questionId)).toEqual([
      { kind: "faq", faqId: first, version: "1" },
      { kind: "policy_section", ...section },
    ]);
    expect(JSON.stringify(await questionOf(result.questionId))).not.toContain(
      "0123456789abcdef01234567",
    );
  });

  it("settles a chosen FAQ that was merged since it was offered without citations", async () => {
    const offered = await embeddedFaq("bilby printer toner order");
    const survivor = await embeddedFaq("bilby printer toner order form");
    const { deps } = dependencies({ settings: openBand });
    const result = await runAsk(viewers.employee, "bilby printer toner order", deps);
    if (result.kind !== "possible") throw new Error(`Expected possible, got ${result.kind}.`);
    expect(result.answers.map((answer) => answer.faq.id)).toContain(offered);
    await content.mergeFaq(writer, offered, 1, survivor, 1, {
      reason: "Same question",
      requestId: requestId(),
    });
    const settleAsk = vi.fn(questions.settleAsk);
    expect(
      await runSettle(
        viewers.employee,
        { questionId: result.questionId, choice: "answered", faqId: offered },
        { questions: () => ({ settleAsk, offeredFaqIds: questions.offeredFaqIds }) },
      ),
    ).toEqual({ kind: "settled", choice: "answered" });
    expect(settleAsk.mock.calls[0]![4]).toEqual({ embedder: null });
    expect(await questionOf(result.questionId)).toMatchObject({ outcome: "answered" });
    expect(await storedCitations(result.questionId)).toBeUndefined();
  });

  it("settles a chosen FAQ the asker can no longer read without citations", async () => {
    const offered = await embeddedFaq("quoll meeting room projector");
    const { deps } = dependencies({ settings: openBand });
    const result = await runAsk(viewers.employee, "quoll meeting room projector", deps);
    if (result.kind !== "possible") throw new Error(`Expected possible, got ${result.kind}.`);
    unreadable.add(offered);
    const settleAsk = vi.fn(questions.settleAsk);
    await runSettle(
      viewers.employee,
      { questionId: result.questionId, choice: "answered", faqId: offered },
      { questions: () => ({ settleAsk, offeredFaqIds: questions.offeredFaqIds }) },
    );
    expect(settleAsk.mock.calls[0]![4]).toEqual({ embedder: null });
    expect(await storedCitations(result.questionId)).toBeUndefined();
  });

  it("records no citation for a possible match settled as sent to HR", async () => {
    const offered = await embeddedFaq("dunnart desk booking app");
    const { deps } = dependencies({ settings: openBand });
    const result = await runAsk(viewers.employee, "dunnart desk booking app", deps);
    if (result.kind !== "possible") throw new Error(`Expected possible, got ${result.kind}.`);
    await runSettle(
      viewers.employee,
      { questionId: result.questionId, choice: "sent_to_hr", faqId: offered },
      { questions: () => questions },
    );
    expect(await questionOf(result.questionId)).toMatchObject({ outcome: "sent_to_hr" });
    expect(await storedCitations(result.questionId)).toBeUndefined();
  });
});

describe("whether an answer answered it", () => {
  const helpful = { questions: () => questions };
  const answeredBy = async (caps: Capabilities, phrasing: string) => {
    await embeddedFaq(phrasing);
    const result = await runAsk(caps, phrasing, dependencies().deps);
    if (result.kind !== "answered") throw new Error(`Expected answered, got ${result.kind}.`);
    return result.questionId;
  };

  it("keeps the asker's yes or no once, and refuses a second", async () => {
    const yes = await answeredBy(viewers.employee, "antechinus kettle descaling rota");
    expect(await runHelpful(viewers.employee, { questionId: yes, helpful: true }, helpful)).toEqual(
      { kind: "marked", helpful: true },
    );
    expect(
      await runHelpful(viewers.employee, { questionId: yes, helpful: false }, helpful),
    ).toEqual({ kind: "refused" });
    expect(await questionOf(yes)).toMatchObject({ helpful: true });

    const no = await answeredBy(viewers.employee, "antechinus kettle descaling rota weekly");
    expect(await runHelpful(viewers.employee, { questionId: no, helpful: false }, helpful)).toEqual(
      { kind: "marked", helpful: false },
    );
    expect(await questionOf(no)).toMatchObject({ helpful: false });
  });

  it("refuses alike another member, a forged id, a question not answered and a bad answer", async () => {
    const questionId = await answeredBy(viewers.employee, "pademelon garden watering roster");
    const unasked = dependencies();
    expect((await runAsk(viewers.employee, "zebra quartz harmonica", unasked.deps)).kind).toBe(
      "out_of_scope",
    );
    const unanswered = (await unasked.recordAsk.mock.results[0]!.value) as { questionId: string };
    for (const [caps, input] of [
      [viewers.colleague, { questionId, helpful: true }],
      [viewers.manager, { questionId, helpful: true }],
      [viewers.employee, { questionId: "5f0c6a52-1b7e-4c3d-9a8f-2e4b6d8c0a1f", helpful: true }],
      [viewers.employee, { questionId: "not-a-question", helpful: true }],
      [viewers.employee, { questionId: unanswered.questionId, helpful: true }],
      [viewers.employee, { questionId, helpful: "yes" }],
      [viewers.employee, { questionId, helpful: undefined }],
      [viewers.employee, { questionId: 7, helpful: true }],
    ] as const) {
      expect(await runHelpful(caps, input, helpful)).toEqual({ kind: "refused" });
    }
    expect(await questionOf(questionId)).not.toHaveProperty("helpful");
  });

  it("is unavailable while the question store is busy", async () => {
    const markHelpful = vi.fn(async () => {
      throw new QuestionServiceError("busy", "Busy.");
    });
    expect(
      await runHelpful(
        viewers.employee,
        { questionId: "5f0c6a52-1b7e-4c3d-9a8f-2e4b6d8c0a1f", helpful: true },
        { questions: () => ({ markHelpful }) },
      ),
    ).toEqual({ kind: "unavailable" });
  });
});

describe("refusing an ask before it costs anything", () => {
  it("refuses words too short or too long without loading the model", async () => {
    const { deps, embedder, recordAsk } = dependencies();
    expect(await runAsk(viewers.employee, "  hi ", deps)).toEqual({
      kind: "invalid",
      reason: "too_short",
    });
    expect(await runAsk(viewers.employee, "a".repeat(301), deps)).toEqual({
      kind: "invalid",
      reason: "too_long",
    });
    expect(await runAsk(viewers.employee, 42, deps)).toEqual({
      kind: "invalid",
      reason: "too_short",
    });
    expect(embedder).not.toHaveBeenCalled();
    expect(recordAsk).not.toHaveBeenCalled();
  });

  it("refuses an ask past the day's limit without embedding or matching it", async () => {
    const embedQuery = vi.fn(fake.embedQuery);
    const counting = { ...fake, embedQuery };
    const { deps } = dependencies({ dailyLimit: 1, embedder: async () => counting });
    expect((await runAsk(viewers.colleague, "quoll bicycle shed access", deps)).kind).not.toBe(
      "limit",
    );
    expect(embedQuery).toHaveBeenCalledOnce();
    expect(await runAsk(viewers.colleague, "quoll bicycle shed access again", deps)).toEqual({
      kind: "limit",
      limit: 1,
    });
    expect(embedQuery).toHaveBeenCalledOnce();
  });

  it("is unavailable, recording nothing, without the model or with the limit set wrongly", async () => {
    const without = dependencies({ embedder: async () => null });
    expect(await runAsk(viewers.employee, "possum mailroom hours", without.deps)).toEqual({
      kind: "unavailable",
    });
    expect(without.recordAsk).not.toHaveBeenCalled();
    const badLimit = dependencies({ dailyLimit: null });
    expect(await runAsk(viewers.employee, "possum mailroom hours", badLimit.deps)).toEqual({
      kind: "unavailable",
    });
    expect(badLimit.embedder).not.toHaveBeenCalled();
  });

  it("tells a member to wait while their last ask is still running", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let embedding = false;
    const slow = {
      ...fake,
      embedQuery: async (text: string) => {
        embedding = true;
        await held;
        return fake.embedQuery(text);
      },
    };
    const { deps } = dependencies({ embedder: async () => slow });
    const first = runAsk(viewers.manager, "wallaby gym membership", deps);
    await vi.waitFor(() => expect(embedding).toBe(true));
    expect(await runAsk(viewers.manager, "wallaby gym membership", deps)).toEqual({
      kind: "busy",
    });
    release();
    expect((await first).kind).toBe("out_of_scope");
  });

  /** An embedder whose query embedding waits until `release` is called. */
  function heldEmbedder() {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let started = 0;
    const embedder: Embedder = {
      ...fake,
      embedQuery: async (text: string) => {
        started += 1;
        await held;
        return fake.embedQuery(text);
      },
    };
    return { embedder, release, started: () => started };
  }

  it("gives up an ask that takes too long, records nothing, and keeps the member busy until its match ends", async () => {
    const stuck = heldEmbedder();
    const slow = dependencies({ embedder: async () => stuck.embedder, timeLimitMs: 50 });
    expect(await runAsk(viewers.colleague, "bilby lift maintenance days", slow.deps)).toEqual({
      kind: "unavailable",
    });
    expect(slow.recordAsk).not.toHaveBeenCalled();
    // The match is still running: a new ask would only add to it.
    const waiting = dependencies();
    expect(await runAsk(viewers.colleague, "bilby lift maintenance days", waiting.deps)).toEqual({
      kind: "busy",
    });
    expect(waiting.recordAsk).not.toHaveBeenCalled();
    stuck.release();
    const next = dependencies();
    await vi.waitFor(async () =>
      expect((await runAsk(viewers.colleague, "bilby lift maintenance days", next.deps)).kind).toBe(
        "out_of_scope",
      ),
    );
    expect(next.recordAsk).toHaveBeenCalledTimes(1);
    expect(slow.recordAsk).not.toHaveBeenCalled();
  });

  it("frees the member of a match that never ends once the ceiling passes", async () => {
    const stuck = heldEmbedder();
    const slow = dependencies({
      embedder: async () => stuck.embedder,
      timeLimitMs: 50,
      holdCeilingMs: 300,
    });
    expect((await runAsk(viewers.manager, "quokka parking permit", slow.deps)).kind).toBe(
      "unavailable",
    );
    expect((await runAsk(viewers.manager, "quokka parking permit", dependencies().deps)).kind).toBe(
      "busy",
    );
    const next = dependencies();
    await vi.waitFor(
      async () =>
        expect((await runAsk(viewers.manager, "quokka parking permit", next.deps)).kind).toBe(
          "out_of_scope",
        ),
      { timeout: 5_000, interval: 100 },
    );
    stuck.release();
  });

  it("tells a member the box is crowded while this process runs as many matches as it may", async () => {
    const stuck = heldEmbedder();
    const first = dependencies({ embedder: async () => stuck.embedder, matchCap: 1 });
    const running = runAsk(viewers.employee, "numbat stationery order", first.deps);
    await vi.waitFor(() => expect(stuck.started()).toBe(1));
    const other = dependencies({ matchCap: 1 });
    // Other members' asks fill the cap: crowded, not the per-member busy.
    expect(await runAsk(viewers.colleague, "numbat stationery order", other.deps)).toEqual({
      kind: "crowded",
    });
    // The member whose ask is running is still told their own question is being answered.
    expect(await runAsk(viewers.employee, "numbat stationery order", other.deps)).toEqual({
      kind: "busy",
    });
    expect(other.recordAsk).not.toHaveBeenCalled();
    stuck.release();
    expect((await running).kind).toBe("out_of_scope");
    expect((await runAsk(viewers.colleague, "numbat stationery order", other.deps)).kind).toBe(
      "out_of_scope",
    );
  });

  it("keeps a timed-out match's slot until the match ends", async () => {
    const stuck = heldEmbedder();
    const slow = dependencies({
      embedder: async () => stuck.embedder,
      timeLimitMs: 50,
      matchCap: 1,
    });
    expect((await runAsk(viewers.employee, "dingo bicycle storage", slow.deps)).kind).toBe(
      "unavailable",
    );
    const other = dependencies({ matchCap: 1 });
    expect(await runAsk(viewers.colleague, "dingo bicycle storage", other.deps)).toEqual({
      kind: "crowded",
    });
    stuck.release();
    await vi.waitFor(async () =>
      expect((await runAsk(viewers.colleague, "dingo bicycle storage", other.deps)).kind).toBe(
        "out_of_scope",
      ),
    );
  });

  it("refuses the frozen bands with any embedder but their own model", async () => {
    const { deps } = dependencies({ settings: { bands, guards } });
    await expect(runAsk(viewers.employee, "emu reception badge", deps)).rejects.toThrow(
      /bands are for/,
    );
  });

  it("makes no network call for a whole ask, its cited passages included", async () => {
    const section = await publishedSection("The dock opens at seven.");
    await embeddedFaq("cassowary loading dock hours", {
      linkedSections: [{ policyId: section.policyId, sectionId: section.sectionId }],
    });
    const fetcher = vi.fn(async () => {
      throw new Error("A fetch was attempted.");
    });
    vi.stubGlobal("fetch", fetcher);
    const requests = [vi.spyOn(http, "request"), vi.spyOn(https, "request")];
    const { deps } = dependencies();
    const result = await runAsk(viewers.employee, "cassowary loading dock hours", deps);
    if (result.kind !== "answered") throw new Error(`Expected answered, got ${result.kind}.`);
    expect(result.answer.passages.map((passage) => passage.body)).toEqual([
      "The dock opens at seven.",
    ]);
    expect(fetcher).not.toHaveBeenCalled();
    for (const request of requests) expect(request).not.toHaveBeenCalled();
  });
});

describe("settling a possible match safely", () => {
  /** A possible match of the employee's, with the FAQs it offered. */
  async function possibleOf(phrasing: string) {
    await embeddedFaq(phrasing);
    await embeddedFaq(`${phrasing} form`);
    const result = await runAsk(
      viewers.employee,
      phrasing,
      dependencies({ settings: openBand }).deps,
    );
    if (result.kind !== "possible") throw new Error(`Expected possible, got ${result.kind}.`);
    return { questionId: result.questionId, offered: result.answers.map((a) => a.faq.id) };
  }
  const built = vi.mocked(buildAnswer);

  it("refuses an FAQ that was not offered, another's question and a settled one, building nothing", async () => {
    const { questionId, offered } = await possibleOf("wombat car park permit");
    const elsewhere = await embeddedFaq("wombat car park permit renewal fee");
    expect(offered).not.toContain(elsewhere);
    const settle = { questions: () => questions };
    built.mockClear();
    for (const [caps, faqId] of [
      [viewers.employee, elsewhere],
      [viewers.colleague, offered[0]!],
      [viewers.employee, "0123456789abcdef01234567"],
    ] as const) {
      expect(await runSettle(caps, { questionId, choice: "answered", faqId }, settle)).toEqual({
        kind: "refused",
      });
    }
    expect(
      await runSettle(viewers.colleague, { questionId, choice: "sent_to_hr" }, settle),
    ).toEqual({ kind: "refused" });
    expect(built).not.toHaveBeenCalled();
    expect(await questionOf(questionId)).toMatchObject({ outcome: "possible" });

    // Settled once, the question is no longer possible: a second settle builds nothing either.
    expect(
      await runSettle(
        viewers.employee,
        { questionId, choice: "answered", faqId: offered[0] },
        settle,
      ),
    ).toEqual({ kind: "settled", choice: "answered" });
    built.mockClear();
    expect(
      await runSettle(
        viewers.employee,
        { questionId, choice: "answered", faqId: offered[1] },
        settle,
      ),
    ).toEqual({ kind: "refused" });
    expect(built).not.toHaveBeenCalled();
  });

  it("holds the member while a settle runs, so settles sent together embed once and an ask waits", async () => {
    const { questionId } = await possibleOf("echidna gym membership");
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const embedder = vi.fn(async () => {
      await held;
      return fake;
    });
    // Grouping by meaning on, so a settle sent to HR waits for the model.
    const settle = {
      questions: () => questions,
      embedder,
      grouping: { ...grouping, model: fake.model, joinThreshold: 0.9 },
    };
    const first = runSettle(viewers.employee, { questionId, choice: "sent_to_hr" }, settle);
    await vi.waitFor(() => expect(embedder).toHaveBeenCalledTimes(1));
    expect(await runSettle(viewers.employee, { questionId, choice: "sent_to_hr" }, settle)).toEqual(
      { kind: "busy" },
    );
    expect(await runAsk(viewers.employee, "echidna gym membership", dependencies().deps)).toEqual({
      kind: "busy",
    });
    release();
    expect(await first).toEqual({ kind: "settled", choice: "sent_to_hr" });
    expect(embedder).toHaveBeenCalledTimes(1);
    expect(await questionOf(questionId)).toMatchObject({ outcome: "sent_to_hr" });
    // Freed once it ends: the member asks again.
    expect(
      (await runAsk(viewers.employee, "echidna gym membership", dependencies().deps)).kind,
    ).not.toBe("busy");
  });

  it("offers the question's FAQs only to its asker, and only while it is possible", async () => {
    const { questionId, offered } = await possibleOf("platypus parking garage");
    expect(await questions.offeredFaqIds(actingOf(viewers.employee), questionId)).toEqual(offered);
    expect(await questions.offeredFaqIds(actingOf(viewers.colleague), questionId)).toBeNull();
    expect(await questions.offeredFaqIds(actingOf(viewers.employee), "not-a-uuid")).toBeNull();
    expect(
      await questions.offeredFaqIds(
        actingOf(viewers.employee),
        "00000000-0000-4000-8000-000000000000",
      ),
    ).toBeNull();
    await questions.settleAsk(actingOf(viewers.employee), questionId, "sent_to_hr");
    expect(await questions.offeredFaqIds(actingOf(viewers.employee), questionId)).toBeNull();
  });
});

describe("the match cap's setting", () => {
  it("defaults to 4 and takes only a whole number from 1 to 32", () => {
    expect(askMatchCap).toBe(4);
    expect(askMatchCapFrom(undefined)).toBe(4);
    expect(askMatchCapFrom(" ")).toBe(4);
    expect(askMatchCapFrom("1")).toBe(1);
    expect(askMatchCapFrom(" 32 ")).toBe(32);
    for (const wrong of ["0", "33", "-1", "4.5", "1e1", "four", "x"]) {
      expect(askMatchCapFrom(wrong)).toBeNull();
    }
  });

  it("makes asking unavailable when it is set wrongly, before anything runs", async () => {
    const { deps, recordAsk } = dependencies({ matchCap: null });
    expect(await runAsk(viewers.employee, "kookaburra office plants", deps)).toEqual({
      kind: "unavailable",
    });
    expect(recordAsk).not.toHaveBeenCalled();
  });
});

describe("the daily limit's setting", () => {
  it("defaults to 30 and takes only a whole number from 1 to 1,000", () => {
    expect(defaultAskLimit).toBe(30);
    expect(askLimitFrom(undefined)).toBe(30);
    expect(askLimitFrom(" ")).toBe(30);
    expect(askLimitFrom("1")).toBe(1);
    expect(askLimitFrom(" 1000 ")).toBe(1_000);
    for (const wrong of ["0", "1001", "-3", "2.5", "1e3", "thirty", "30 a day"]) {
      expect(askLimitFrom(wrong)).toBeNull();
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
