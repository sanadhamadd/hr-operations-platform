import { createHash, randomUUID } from "node:crypto";

import { Double, ObjectId, type Document, type MongoClient } from "mongodb";

import {
  assertGroupingModel,
  checkedGrouping,
  grouping,
  normalisedQuestion,
  type Grouping,
} from "@/lib/matching/grouping";
import { textProblem } from "@/lib/forms/fields";

import { readDataConfig } from "../config";
import { createMongoClient, errorCodes, isServerError } from "../connection";
import { isVectorOf, type Embedder } from "../embeddings";
import { questionLimits, questionTextRetentionDays } from "../migrations/0017-questions";
import { answerRecordLimits } from "../migrations/0020-answer-records";
import type { ActingUser } from "./people-service";
import { groupIdPattern, resolveOpenGroup } from "./resolve-group";
import { auditActor, currentPeople, toObjectId, userIdPattern, type Actor } from "./rules";
import {
  inQuestionTransaction,
  nearestQuestionVectors,
  TransactionTimeLimit,
  type QuestionTx,
} from "./transaction";

/*
 * The writer of questions, and the only module that reads MONGODB_QUESTIONS_URL. Every ask is one
 * transaction that re-checks the asker, counts the ask against the day, stores the question and,
 * apart from it, its words and asker, and groups an unanswered question: with an open group in the
 * same words, else with the open group of the nearest kept question by meaning when it scores at
 * least the join threshold, else in a new group. A grouped question's vector is stored apart, with
 * its words' expiry, and only this service reads it. Without the model, or when the vector search
 * fails, the question is grouped by its words alone; the ask never fails for it. Ids are random and every time kept past 90 days is a UTC day, so once the TTL deletes the
 * words and asker nothing left can date an ask or name who made it.
 */

/** The question database user, as setup.ts creates it; a data test keeps the two equal. */
export const questionsUser = "hr-questions";

export class QuestionServiceError extends Error {
  constructor(
    readonly code:
      "not_authorized" | "invalid_input" | "not_found" | "conflict" | "busy" | "rate_limited",
    message: string,
  ) {
    super(message);
    this.name = "QuestionServiceError";
  }
}

const fail = (code: QuestionServiceError["code"], message: string): never => {
  throw new QuestionServiceError(code, message);
};

export type AskOutcome = "answered" | "possible" | "not_answered";

/** A vector as stored: every value a double, as the validator requires, never an int. */
export const storedVector = (vector: readonly number[]) => vector.map((value) => new Double(value));

/** The smallest group whose count is shown or audited; below it, only "under 5". */
export const smallCellMinimum = 5;

/**
 * How a grouped question was grouped: "meaning" when its vector was made and searched, so it
 * joined or opened a group with meaning considered and can attract later joins; "unavailable"
 * when there was no model or the search failed, so only its words counted; "off" when grouping
 * by meaning is turned off, so no vector was made. null when not grouped.
 */
export type Meaning = "meaning" | "unavailable" | "off" | null;

/**
 * What an answer cited, as the answer built for the asker gives it: the FAQ at its version, then
 * each policy section by the published version it was quoted from.
 */
export type AnswerCitation =
  | { kind: "faq"; id: string; version: number }
  | { kind: "policy_section"; policyId: string; versionId: string; sectionId: string };

export type QuestionService = {
  /**
   * Records a question and how the matcher answered it: the FAQ for answered, the FAQs offered
   * (at most three, best first) for possible, neither for not_answered, which is grouped. With `dailyLimit`, an ask past the asker's limit for the
   * UTC day is refused with rate_limited, and concurrent asks cannot pass it together.
   * An answered ask may keep what its answer cited, its FAQ's citation first.
   */
  recordAsk(
    user: ActingUser,
    input: {
      text: string;
      outcome: AskOutcome;
      faqId?: string;
      candidateIds?: readonly string[];
      citations?: readonly AnswerCitation[];
    },
    options?: { dailyLimit?: number; embedder?: Embedder | null },
  ): Promise<{ questionId: string; groupId: string | null; meaning: Meaning }>;
  /**
   * The asker's answer to a possible match: the offered FAQ `faqId` answered the question, or
   * the asker sends it to HR, which groups it. Once only, by the asker only, while the words are
   * kept; an FAQ that was not offered is refused. An answered settle may keep what the chosen
   * FAQ's answer cited, that FAQ's citation first.
   */
  settleAsk(
    user: ActingUser,
    questionId: string,
    outcome: "answered" | "sent_to_hr",
    faqId?: string,
    options?: { embedder?: Embedder | null; citations?: readonly AnswerCitation[] },
  ): Promise<{ groupId: string | null; meaning: Meaning }>;
  /**
   * The asker says whether the answer to their answered question helped. Once per question, by
   * its asker only, while the words are kept; a question that was not answered is refused.
   */
  markHelpful(user: ActingUser, questionId: string, helpful: boolean): Promise<void>;
  /**
   * HR closes a group without an FAQ, saying why; the same words then open a new group. Audited
   * with the reason. Nobody is told.
   */
  resolveGroup(
    user: ActingUser,
    groupId: string,
    options: { reason: string; requestId: string },
  ): Promise<void>;
  /** How many questions the acting user has asked on the current UTC day. A number, nothing else. */
  asksToday(user: ActingUser): Promise<number>;
  /**
   * The FAQ ids a possible match offered the acting user, best first: only for a question of
   * theirs, still possible, whose words are still kept; null for any other, alike, so the answer
   * says nothing about whose question an id is. Reads only, so a settle can refuse an FAQ that was
   * not offered before it builds anything; settleAsk still checks again in its transaction.
   */
  offeredFaqIds(user: ActingUser, questionId: string): Promise<string[] | null>;
};

const dayMs = 86_400_000;
const retentionMs = questionTextRetentionDays * dayMs;
/** How long a daily count is kept: past its day, plus a day's margin. */
const dailyCountMs = 2 * dayMs;
/** How often a transaction that met a duplicate key is run again before it gives up. */
const duplicateRetries = 2;

/** The UTC day of `at`, at midnight: the only time a question keeps past its words. */
export function utcDay(at: Date): Date {
  return new Date(Math.floor(at.getTime() / dayMs) * dayMs);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export { normalisedQuestion };

/** An open group's key: a hash of the normalised words, never the words themselves. */
export const openKeyOf = (text: string) => sha256(normalisedQuestion(text));

/** A daily count's key: a hash of the account and the day, so it holds no plain account id. */
const dailyKeyOf = (authUserId: string, day: Date) =>
  sha256(`${authUserId}:${day.toISOString().slice(0, 10)}`);

/** The longest reason for closing a group, the audit event's limit. */
export const closeReasonLimit = 500;

/** A close reason: present, within its limit, on one line, and passing the shared text rule. */
function closeReason(value: unknown): string {
  if (typeof value !== "string") return fail("invalid_input", "A reason is required.");
  const reason = value.trim();
  if (reason.length === 0) return fail("invalid_input", "A reason is required.");
  if (reason.length > closeReasonLimit) {
    return fail("invalid_input", `The reason is longer than ${closeReasonLimit} characters.`);
  }
  if (textProblem(reason) !== null) {
    return fail("invalid_input", "The reason has characters that aren't allowed.");
  }
  return reason;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const objectIdPattern = /^[0-9a-f]{24}$/;
const sectionIdPattern = /^[0-9a-f]{16}$/;
const largestInt = 2 ** 31 - 1;

/**
 * The citations of an answer to the FAQ `faqId`, as stored: the FAQ's own first, at a version,
 * then distinct policy sections, at most answerRecordLimits.citations in all. Only the shape is
 * checked: the service reads no FAQ or policy, so the caller passes the citations of the answer it
 * built for the asker, never ones a browser sent.
 */
function storedCitations(value: unknown, faqId: ObjectId): Document[] {
  const refuse = (why: string): never => fail("invalid_input", `The citations ${why}.`);
  if (!Array.isArray(value) || value.length < 1 || value.length > answerRecordLimits.citations) {
    return refuse(`are one to ${answerRecordLimits.citations} citations`);
  }
  const seen = new Set<string>();
  return value.map((item: unknown, index) => {
    const citation = (typeof item === "object" && item !== null ? item : {}) as Record<
      string,
      unknown
    >;
    const keys = Object.keys(citation).sort().join();
    if (index === 0) {
      if (
        citation.kind !== "faq" ||
        keys !== "id,kind,version" ||
        typeof citation.id !== "string" ||
        !objectIdPattern.test(citation.id) ||
        !Number.isSafeInteger(citation.version) ||
        (citation.version as number) < 1 ||
        (citation.version as number) > largestInt
      ) {
        return refuse("start with the FAQ's, by its id and version");
      }
      if (!faqId.equals(citation.id)) return refuse("start with the answered FAQ's");
      return { kind: "faq", faqId, version: citation.version as number };
    }
    if (
      citation.kind !== "policy_section" ||
      keys !== "kind,policyId,sectionId,versionId" ||
      typeof citation.policyId !== "string" ||
      !objectIdPattern.test(citation.policyId) ||
      typeof citation.versionId !== "string" ||
      !objectIdPattern.test(citation.versionId) ||
      typeof citation.sectionId !== "string" ||
      !sectionIdPattern.test(citation.sectionId)
    ) {
      return refuse("after the FAQ's are policy sections, by policy, version and section");
    }
    const key = `${citation.policyId}:${citation.versionId}:${citation.sectionId}`;
    if (seen.has(key)) return refuse("cite each section once");
    seen.add(key);
    return {
      kind: "policy_section",
      policyId: new ObjectId(citation.policyId),
      versionId: new ObjectId(citation.versionId),
      sectionId: citation.sectionId,
    };
  });
}

function questionText(value: unknown): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (text.length < questionLimits.textMin || text.length > questionLimits.text) {
    return fail(
      "invalid_input",
      `A question has ${questionLimits.textMin} to ${questionLimits.text} characters.`,
    );
  }
  return text;
}

/**
 * Loads the acting user in the transaction: an active member whose person is current, and an HR
 * member when `hrOnly`. It reads only the membership by id and the person by id, and only the
 * fields the check needs.
 */
async function loadMember(
  tx: QuestionTx,
  user: ActingUser,
  hrOnly = false,
): Promise<{ authUserId: string; actor: Actor | null }> {
  const authUserId = user?.authUserId;
  if (typeof authUserId !== "string" || !userIdPattern.test(authUserId)) {
    return fail("not_authorized", "The acting user id is not a valid account id.");
  }
  const membership = await tx.memberships.findOne(
    { _id: authUserId },
    { projection: { status: 1, role: 1, personId: 1 } },
  );
  if (membership?.status !== "active") {
    return fail("not_authorized", "Only active members may ask questions.");
  }
  if (hrOnly && membership.role !== "hr") {
    return fail("not_authorized", "Only HR may resolve a question group.");
  }
  const person = await tx.people.findOne(
    { _id: membership.personId, ...currentPeople },
    { projection: { _id: 1 } },
  );
  if (!person) return fail("not_authorized", "The acting user has no current person record.");
  return {
    authUserId,
    actor: membership.role === "hr" ? { personId: person._id, authUserId, role: "hr" } : null,
  };
}

/** Refuses a client that is not authenticated as the question user of `database`. */
function assertQuestionsClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== questionsUser || credentials.source !== database) {
    throw new Error("The question service must connect as the question user of its database.");
  }
}

type Dependencies = {
  client: MongoClient;
  database: string;
  transactionTimeLimitMs?: number;
  /** The clock; tests set it to ask on another day. */
  now?: () => Date;
  /** The join threshold and its model; tests set one for the fake embedder. */
  grouping?: Grouping;
  /** How long embedding and searching one question may take before it is grouped by words. */
  meaningTimeLimitMs?: number;
};

/** The default time embedding and searching one question may take, together. */
export const defaultMeaningTimeLimitMs = 2_000;

class MeaningTimeLimit extends Error {
  constructor() {
    super("Embedding and searching the question took too long.");
    this.name = "MeaningTimeLimit";
  }
}

/** `work`, or a MeaningTimeLimit once `limitMs` has passed; the work itself is left to finish. */
async function withinTime<T>(work: Promise<T>, limitMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new MeaningTimeLimit()), limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A grouped question's vector and the kept questions nearest it, best first. */
type Nearest = { vector: number[]; model: string; hits: { questionId: string; score: number }[] };

export function createQuestionService({
  client,
  database,
  transactionTimeLimitMs,
  now = () => new Date(),
  grouping: groupingSettings = grouping,
  meaningTimeLimitMs = defaultMeaningTimeLimitMs,
}: Dependencies): QuestionService {
  assertQuestionsClient(client, database);
  const settings = checkedGrouping(groupingSettings);

  /**
   * Embeds `text` and finds the kept questions nearest it, before the transaction: a vector
   * search cannot run inside one. Both together have meaningTimeLimitMs. Null when there is no
   * model, the model is not the threshold's, either step fails or the time runs out; the failure
   * is logged by the error's name alone, never with the words or a vector.
   */
  async function nearest(
    text: string,
    embedder: Embedder | null | undefined,
    at: Date,
  ): Promise<Nearest | null> {
    // Off: no vector is made, searched or stored.
    if (settings.joinThreshold === null || !embedder) return null;
    const deadline = Date.now() + meaningTimeLimitMs;
    try {
      assertGroupingModel(settings, embedder.model);
      const [vector] = await withinTime(embedder.embedPassages([text]), meaningTimeLimitMs);
      if (!isVectorOf(embedder, vector)) throw new TypeError("The model made no usable vector.");
      const left = deadline - Date.now();
      if (left <= 0) throw new MeaningTimeLimit();
      const hits = await nearestQuestionVectors(client, database, {
        vector: vector as number[],
        model: embedder.model,
        now: at,
        maxTimeMS: left,
      });
      return { vector: vector as number[], model: embedder.model, hits };
    } catch (error) {
      const name = error instanceof Error ? error.name : "unknown error";
      console.error(`Grouping by meaning is unavailable (${name}); grouping by words alone.`);
      return null;
    }
  }

  const meaningOf = (near: Nearest | null): Meaning =>
    settings.joinThreshold === null ? "off" : near ? "meaning" : "unavailable";

  /** One transaction. A duplicate key is passed on as it is, for `retried` to judge. */
  async function transact<T>(work: (tx: QuestionTx) => Promise<T>): Promise<T> {
    try {
      return await inQuestionTransaction(
        client,
        database,
        work,
        transactionTimeLimitMs === undefined ? {} : { timeLimitMs: transactionTimeLimitMs },
      );
    } catch (error) {
      if (isServerError(error, errorCodes.documentValidationFailure)) {
        fail("invalid_input", "The question does not match the record's rules.");
      }
      if (error instanceof TransactionTimeLimit) {
        fail("busy", "Many questions are being asked at once; try again shortly.");
      }
      throw error;
    }
  }

  /**
   * Runs a transaction again from the start after a duplicate key, which aborts it: two first
   * asks of the day, or two identical questions opening a group, at once. When `limited` says the
   * asker's count, read afresh outside the aborted transaction, has reached the limit, the ask is
   * refused as rate_limited; once the retries run out it is a conflict, never rate_limited, so
   * no one under the limit is told they reached it.
   */
  async function retried<T>(work: () => Promise<T>, limited?: () => Promise<boolean>) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        if (!isServerError(error, errorCodes.duplicateKey)) throw error;
        if (limited && (await limited())) {
          fail("rate_limited", "The daily number of questions has been reached.");
        }
        if (attempt >= duplicateRetries) {
          fail("conflict", "Many questions were asked at once; try again.");
        }
      }
    }
  }

  /**
   * Adds the question to the open group for its words; else, with `near`, to the open group of
   * the nearest kept question scoring at least the join threshold; else opens a group with it as
   * representative. A key whose group was resolved or is gone is replaced. The key expires with
   * the words, and so does the question's vector, stored here when `near` holds one. The scores
   * decide the join and are kept nowhere.
   */
  async function grouped(
    tx: QuestionTx,
    questionId: string,
    text: string,
    day: Date,
    expiresAt: Date,
    near: Nearest | null,
  ): Promise<string> {
    const groupId = await joinedOrOpened(tx, questionId, text, day, expiresAt, near);
    if (near) {
      await tx.questionVectors.insertOne({
        _id: questionId,
        embedding: storedVector(near.vector),
        embeddingModel: near.model,
        expiresAt,
      });
    }
    return groupId;
  }

  async function joinedOrOpened(
    tx: QuestionTx,
    questionId: string,
    text: string,
    day: Date,
    expiresAt: Date,
    near: Nearest | null,
  ): Promise<string> {
    const join = async (groupId: unknown) => {
      const { matchedCount } = await tx.questionGroups.updateOne(
        { _id: groupId, state: "open" },
        { $inc: { count: 1 }, $set: { updatedOn: day } },
      );
      return matchedCount === 1;
    };
    const key = openKeyOf(text);
    const existing = await tx.openKeys.findOne({ _id: key });
    if (existing) {
      if (await join(existing.groupId)) return String(existing.groupId);
      await tx.openKeys.deleteOne({ _id: key, groupId: existing.groupId });
    }

    const close = (near?.hits ?? []).filter(
      (hit) =>
        settings.joinThreshold !== null &&
        hit.score >= settings.joinThreshold &&
        hit.questionId !== questionId,
    );
    if (close.length > 0) {
      const members = await tx.questions.findMany(
        { _id: { $in: close.map((hit) => hit.questionId) }, groupId: { $exists: true } },
        { limit: close.length, projection: { groupId: 1 } },
      );
      const groupOf = new Map(
        members.map((member) => [String(member._id), String(member.groupId)]),
      );
      const open = new Set(
        (
          await tx.questionGroups.findMany(
            { _id: { $in: [...new Set(groupOf.values())] as never[] }, state: "open" },
            { limit: close.length, projection: { _id: 1 } },
          )
        ).map((group) => String(group._id)),
      );
      // The best-scoring hit whose group is still open; hits come best first.
      const best = close.map((hit) => groupOf.get(hit.questionId)).find((id) => id && open.has(id));
      if (best && (await join(best))) return best;
    }

    const groupId = randomUUID();
    await tx.questionGroups.insertOne({
      _id: groupId,
      state: "open",
      count: 1,
      representativeId: questionId,
      createdOn: day,
      updatedOn: day,
    });
    await tx.openKeys.insertOne({ _id: key, groupId, expiresAt });
    return groupId;
  }

  return {
    async recordAsk(user, input, options = {}) {
      const text = questionText(input?.text);
      const outcome = input?.outcome;
      if (outcome !== "answered" && outcome !== "possible" && outcome !== "not_answered") {
        return fail("invalid_input", "An ask is answered, possible or not_answered.");
      }
      if ((outcome === "answered") !== (input.faqId !== undefined)) {
        return fail("invalid_input", "An answered ask names its FAQ; no other does.");
      }
      const offered = input.candidateIds;
      if ((outcome === "possible") !== (offered !== undefined)) {
        return fail("invalid_input", "A possible ask names the FAQs offered; no other does.");
      }
      if (
        offered !== undefined &&
        (!Array.isArray(offered) ||
          offered.length < 1 ||
          offered.length > questionLimits.candidates ||
          new Set(offered).size !== offered.length)
      ) {
        return fail("invalid_input", "A possible ask offers one to three different FAQs.");
      }
      const faqId = input.faqId === undefined ? null : toObjectId(input.faqId, "The FAQ id");
      const candidateIds = offered?.map((id) => toObjectId(id, "An offered FAQ id")) ?? null;
      if (input.citations !== undefined && !faqId) {
        return fail("invalid_input", "Only an answered ask keeps citations.");
      }
      const citations =
        input.citations === undefined || !faqId ? null : storedCitations(input.citations, faqId);
      const limit = options.dailyLimit;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        return fail("invalid_input", "A daily limit is a positive whole number.");
      }

      const at = now();
      const day = utcDay(at);
      const expiresAt = new Date(at.getTime() + retentionMs);
      const questionId = randomUUID();
      let asker: string | null = null;
      const near = outcome === "not_answered" ? await nearest(text, options.embedder, at) : null;
      const meaning: Meaning = outcome !== "not_answered" ? null : meaningOf(near);

      return retried(
        () =>
          transact(async (tx) => {
            const { authUserId } = await loadMember(tx, user);
            asker = authUserId;
            // Every ask of the day writes this one document, so concurrent asks conflict and are
            // retried: a count read alone would let two asks at the limit's edge both commit.
            await tx.dailyAsks.updateOne(
              {
                _id: dailyKeyOf(authUserId, day),
                ...(limit === undefined ? {} : { count: { $lt: limit } }),
              },
              {
                $inc: { count: 1 },
                $setOnInsert: { expiresAt: new Date(day.getTime() + dailyCountMs) },
              },
              { upsert: true },
            );
            const groupId =
              outcome === "not_answered"
                ? await grouped(tx, questionId, text, day, expiresAt, near)
                : null;
            await tx.questions.insertOne({
              _id: questionId,
              askedOn: day,
              outcome,
              ...(faqId ? { faqId } : {}),
              ...(candidateIds ? { candidateIds } : {}),
              ...(citations ? { citations } : {}),
              ...(groupId ? { groupId } : {}),
            });
            await tx.questionTexts.insertOne({
              _id: questionId,
              askedBy: authUserId,
              text,
              askedOn: day,
              expiresAt,
            });
            return { questionId, groupId, meaning };
          }),
        limit === undefined
          ? undefined
          : async () =>
              asker !== null &&
              (await transact(async (tx) => {
                const counted = await tx.dailyAsks.findOne(
                  { _id: dailyKeyOf(asker as string, day) },
                  { projection: { count: 1 } },
                );
                return Number(counted?.count ?? 0) >= limit;
              })),
      );
    },

    async settleAsk(user, questionId, outcome, faqId, options = {}) {
      if (typeof questionId !== "string" || !uuidPattern.test(questionId)) {
        return fail("invalid_input", "The question id is not a valid id.");
      }
      if (outcome !== "answered" && outcome !== "sent_to_hr") {
        return fail("invalid_input", "A possible match is settled as answered or sent_to_hr.");
      }
      if ((outcome === "answered") !== (faqId !== undefined)) {
        return fail(
          "invalid_input",
          "An answered match names the FAQ chosen; sent_to_hr does not.",
        );
      }
      const chosen = faqId === undefined ? null : toObjectId(faqId, "The FAQ id");
      if (options.citations !== undefined && !chosen) {
        return fail("invalid_input", "Only an answered settle keeps citations.");
      }
      const citations =
        options.citations === undefined || !chosen
          ? null
          : storedCitations(options.citations, chosen);
      // The words are read first, outside the transaction, only to embed them: the transaction
      // reads them again and refuses unless they are the asker's and still kept. A question that
      // is no longer possible is refused here too, so settling it again never embeds or searches.
      let near: Nearest | null = null;
      let meaning: Meaning = outcome === "sent_to_hr" ? meaningOf(null) : null;
      if (outcome === "sent_to_hr" && settings.joinThreshold !== null) {
        const words = await transact(async (tx) => {
          const { authUserId } = await loadMember(tx, user);
          const kept = await tx.questionTexts.findOne(
            { _id: questionId, askedBy: authUserId, expiresAt: { $gt: now() } },
            { projection: { text: 1 } },
          );
          if (!kept) return null;
          const question = await tx.questions.findOne(
            { _id: questionId },
            { projection: { outcome: 1 } },
          );
          if (question?.outcome !== "possible") {
            return fail("conflict", "This question is already settled.");
          }
          return kept;
        });
        if (!words) return fail("not_found", "No such question of yours.");
        near = await nearest(String(words.text), options.embedder, now());
        meaning = meaningOf(near);
      }
      return retried(() =>
        transact(async (tx) => {
          const { authUserId } = await loadMember(tx, user);
          const at = now();
          const words = await tx.questionTexts.findOne(
            { _id: questionId, askedBy: authUserId, expiresAt: { $gt: at } },
            { projection: { text: 1, expiresAt: 1 } },
          );
          if (!words) return fail("not_found", "No such question of yours.");
          const question = await tx.questions.findOne(
            { _id: questionId },
            { projection: { outcome: 1, candidateIds: 1 } },
          );
          if (question?.outcome !== "possible") {
            return fail("conflict", "This question is already settled.");
          }
          if (
            chosen &&
            !((question.candidateIds ?? []) as { equals(other: unknown): boolean }[]).some((id) =>
              id.equals(chosen),
            )
          ) {
            return fail("invalid_input", "Only an FAQ that was offered can be chosen.");
          }
          const groupId =
            outcome === "sent_to_hr"
              ? await grouped(tx, questionId, String(words.text), utcDay(at), words.expiresAt, near)
              : null;
          const { matchedCount } = await tx.questions.updateOne(
            { _id: questionId, outcome: "possible" },
            {
              $set: {
                outcome,
                ...(chosen ? { faqId: chosen } : {}),
                ...(citations ? { citations } : {}),
                ...(groupId ? { groupId } : {}),
              },
            },
          );
          if (matchedCount === 0) return fail("conflict", "This question is already settled.");
          return { groupId, meaning };
        }),
      );
    },

    async markHelpful(user, questionId, helpful) {
      if (typeof questionId !== "string" || !uuidPattern.test(questionId)) {
        return fail("invalid_input", "The question id is not a valid id.");
      }
      if (typeof helpful !== "boolean") {
        return fail("invalid_input", "Whether the answer helped is yes or no.");
      }
      await transact(async (tx) => {
        const { authUserId } = await loadMember(tx, user);
        const at = now();
        const words = await tx.questionTexts.findOne(
          { _id: questionId, askedBy: authUserId, expiresAt: { $gt: at } },
          { projection: { _id: 1 } },
        );
        if (!words) return fail("not_found", "No such question of yours.");
        // One conditional write: concurrent marks conflict, and the one retried after the first
        // commits finds the flag already set.
        const { matchedCount } = await tx.questions.updateOne(
          { _id: questionId, outcome: "answered", helpful: { $exists: false } },
          { $set: { helpful, helpfulOn: utcDay(at) } },
        );
        if (matchedCount > 0) return;
        const question = await tx.questions.findOne(
          { _id: questionId },
          { projection: { outcome: 1 } },
        );
        return question?.outcome === "answered"
          ? fail("conflict", "This answer has already been marked.")
          : fail("conflict", "Only an answered question can be marked helpful.");
      });
    },

    async resolveGroup(user, groupId, options) {
      if (typeof groupId !== "string" || !groupIdPattern.test(groupId)) {
        return fail("invalid_input", "The group id is not a valid id.");
      }
      const requestId = options?.requestId;
      if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 100) {
        return fail("invalid_input", "A change needs its request id.");
      }
      const reason = closeReason(options?.reason);
      await transact(async (tx) => {
        const { actor } = await loadMember(tx, user, true);
        const at = now();
        const resolved = await resolveOpenGroup(tx, groupId, (actor as Actor).authUserId, at);
        if ("refused" in resolved) return fail(resolved.refused, resolved.message);
        await tx.auditEvents.insertOne({
          at,
          actor: auditActor(actor as Actor),
          action: "questions.group_resolved",
          target: { type: "question_group", id: groupId },
          // A count under five is not recorded, as it is not shown.
          before:
            resolved.count >= smallCellMinimum
              ? { state: "open", count: resolved.count }
              : { state: "open", countBand: "under_5" },
          after: { state: "resolved" },
          reason,
          requestId,
        });
      });
    },

    async offeredFaqIds(user, questionId) {
      if (typeof questionId !== "string" || !uuidPattern.test(questionId)) return null;
      return transact(async (tx) => {
        const { authUserId } = await loadMember(tx, user);
        const words = await tx.questionTexts.findOne(
          { _id: questionId, askedBy: authUserId, expiresAt: { $gt: now() } },
          { projection: { _id: 1 } },
        );
        if (!words) return null;
        const question = await tx.questions.findOne(
          { _id: questionId },
          { projection: { outcome: 1, candidateIds: 1 } },
        );
        if (question?.outcome !== "possible") return null;
        return ((question.candidateIds ?? []) as unknown[]).map(String);
      });
    },

    async asksToday(user) {
      return transact(async (tx) => {
        const { authUserId } = await loadMember(tx, user);
        const counted = await tx.dailyAsks.findOne(
          { _id: dailyKeyOf(authUserId, utcDay(now())) },
          { projection: { count: 1 } },
        );
        return Number(counted?.count ?? 0);
      });
    },
  };
}

let shared: QuestionService | undefined;

/** The service over the question user's connection, created once per process. */
export function questionService(
  env: Record<string, string | undefined> = process.env,
): QuestionService {
  if (!shared) {
    if (!env.MONGODB_QUESTIONS_URL) throw new Error("MONGODB_QUESTIONS_URL must be set.");
    const { url, database } = readDataConfig({
      MONGODB_URL: env.MONGODB_QUESTIONS_URL,
      MONGODB_DATABASE: env.MONGODB_DATABASE,
    });
    shared = createQuestionService({ client: createMongoClient(url), database });
  }
  return shared;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
