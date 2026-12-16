import { createHash, randomUUID } from "node:crypto";

import type { MongoClient } from "mongodb";

import { readDataConfig } from "../config";
import { createMongoClient, errorCodes, isServerError } from "../connection";
import { questionLimits, questionTextRetentionDays } from "../migrations/0017-questions";
import type { ActingUser } from "./people-service";
import { auditActor, currentPeople, toObjectId, userIdPattern, type Actor } from "./rules";
import { inQuestionTransaction, TransactionTimeLimit, type QuestionTx } from "./transaction";

/*
 * The writer of questions, and the only module that reads MONGODB_QUESTIONS_URL. Every ask is one
 * transaction that re-checks the asker, counts the ask against the day, stores the question and,
 * apart from it, its words and asker, and groups an unanswered question with others in the same
 * words. Ids are random and every time kept past 90 days is a UTC day, so once the TTL deletes the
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

export type QuestionService = {
  /**
   * Records a question and how the matcher answered it: the FAQ for answered, the FAQs offered
   * (at most three, best first) for possible, neither for not_answered, which is grouped. With `dailyLimit`, an ask past the asker's limit for the
   * UTC day is refused with rate_limited, and concurrent asks cannot pass it together.
   */
  recordAsk(
    user: ActingUser,
    input: { text: string; outcome: AskOutcome; faqId?: string; candidateIds?: readonly string[] },
    options?: { dailyLimit?: number },
  ): Promise<{ questionId: string; groupId: string | null }>;
  /**
   * The asker's answer to a possible match: the offered FAQ `faqId` answered the question, or
   * the asker sends it to HR, which groups it. Once only, by the asker only, while the words are
   * kept; an FAQ that was not offered is refused.
   */
  settleAsk(
    user: ActingUser,
    questionId: string,
    outcome: "answered" | "sent_to_hr",
    faqId?: string,
  ): Promise<{ groupId: string | null }>;
  /** HR marks a group resolved; the same words then open a new group. Audited. */
  resolveGroup(user: ActingUser, groupId: string, options: { requestId: string }): Promise<void>;
  /** How many questions the acting user has asked on the current UTC day. A number, nothing else. */
  asksToday(user: ActingUser): Promise<number>;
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

/**
 * The words two questions must share to be grouped: NFKC, lower case, straight quotes, single
 * spaces and no closing punctuation, so "Leave?" and "leave" are one question.
 */
export function normalisedQuestion(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”‟″]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[?.!\s]+$/, "");
}

/** An open group's key: a hash of the normalised words, never the words themselves. */
export const openKeyOf = (text: string) => sha256(normalisedQuestion(text));

/** A daily count's key: a hash of the account and the day, so it holds no plain account id. */
const dailyKeyOf = (authUserId: string, day: Date) =>
  sha256(`${authUserId}:${day.toISOString().slice(0, 10)}`);

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
};

export function createQuestionService({
  client,
  database,
  transactionTimeLimitMs,
  now = () => new Date(),
}: Dependencies): QuestionService {
  assertQuestionsClient(client, database);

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
   * Adds the question to the open group for its words, or opens one with it as representative.
   * A key whose group was resolved or is gone is replaced. The key expires with the words.
   */
  async function grouped(
    tx: QuestionTx,
    questionId: string,
    text: string,
    day: Date,
    expiresAt: Date,
  ): Promise<string> {
    const key = openKeyOf(text);
    const existing = await tx.openKeys.findOne({ _id: key });
    if (existing) {
      const { matchedCount } = await tx.questionGroups.updateOne(
        { _id: existing.groupId, state: "open" },
        { $inc: { count: 1 }, $set: { updatedOn: day } },
      );
      if (matchedCount === 1) return String(existing.groupId);
      await tx.openKeys.deleteOne({ _id: key, groupId: existing.groupId });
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
      const limit = options.dailyLimit;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        return fail("invalid_input", "A daily limit is a positive whole number.");
      }

      const at = now();
      const day = utcDay(at);
      const expiresAt = new Date(at.getTime() + retentionMs);
      const questionId = randomUUID();
      let asker: string | null = null;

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
                ? await grouped(tx, questionId, text, day, expiresAt)
                : null;
            await tx.questions.insertOne({
              _id: questionId,
              askedOn: day,
              outcome,
              ...(faqId ? { faqId } : {}),
              ...(candidateIds ? { candidateIds } : {}),
              ...(groupId ? { groupId } : {}),
            });
            await tx.questionTexts.insertOne({
              _id: questionId,
              askedBy: authUserId,
              text,
              askedOn: day,
              expiresAt,
            });
            return { questionId, groupId };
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

    async settleAsk(user, questionId, outcome, faqId) {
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
              ? await grouped(tx, questionId, String(words.text), utcDay(at), words.expiresAt)
              : null;
          const { matchedCount } = await tx.questions.updateOne(
            { _id: questionId, outcome: "possible" },
            {
              $set: {
                outcome,
                ...(chosen ? { faqId: chosen } : {}),
                ...(groupId ? { groupId } : {}),
              },
            },
          );
          if (matchedCount === 0) return fail("conflict", "This question is already settled.");
          return { groupId };
        }),
      );
    },

    async resolveGroup(user, groupId, options) {
      if (typeof groupId !== "string" || !uuidPattern.test(groupId)) {
        return fail("invalid_input", "The group id is not a valid id.");
      }
      const requestId = options?.requestId;
      if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 100) {
        return fail("invalid_input", "A change needs its request id.");
      }
      await transact(async (tx) => {
        const { actor } = await loadMember(tx, user, true);
        const group = await tx.questionGroups.findOne(
          { _id: groupId },
          { projection: { state: 1, count: 1 } },
        );
        if (!group) return fail("not_found", "No such question group.");
        const at = now();
        const { matchedCount } = await tx.questionGroups.updateOne(
          { _id: groupId, state: "open" },
          { $set: { state: "resolved", resolvedAt: at, resolvedBy: (actor as Actor).authUserId } },
        );
        if (matchedCount === 0) return fail("conflict", "This group is already resolved.");
        await tx.openKeys.deleteOne({ groupId });
        await tx.auditEvents.insertOne({
          at,
          actor: auditActor(actor as Actor),
          action: "questions.group_resolved",
          target: { type: "question_group", id: groupId },
          before: { state: "open", count: group.count },
          after: { state: "resolved" },
          requestId,
        });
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
