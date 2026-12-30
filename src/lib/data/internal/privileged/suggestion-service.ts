import { createHash, randomUUID } from "node:crypto";

import { ObjectId, type MongoClient } from "mongodb";

import { textProblem } from "@/lib/forms/fields";

import { readDataConfig } from "../config";
import { createMongoClient, errorCodes, isServerError } from "../connection";
import {
  suggestionLimits,
  suggestionRetentionDays,
} from "../migrations/0029-suggestions-and-access-events";
import { canOpenFaq } from "./content-service";
import type { ActingUser } from "./people-service";
import { currentPeople, userIdPattern } from "./rules";
import { inSuggestionTransaction, TransactionTimeLimit, type SuggestionTx } from "./transaction";

/*
 * The writer of FAQ suggestions, and the only module that reads MONGODB_SUGGESTIONS_URL. A member
 * who isn't HR suggests a change to an FAQ they can read, with a reason and, if they like, new
 * wording; they may withdraw it while it waits. Each is one transaction that checks the member
 * again. The login inserts outlines, words and withdrawals and counts in its own counter; it can't
 * change a suggestion, so only the content service records HR's decision.
 *
 * One waiting suggestion per person per FAQ is this service's rule: an outline stays pending after
 * a withdrawal or past its expiry, so each new one takes the person's next attempt number for the
 * FAQ, and the unique { authUserId, faqId, attempt } index lets only one of two made at once stand.
 */

/** The suggestion database user, as setup.ts creates it; a data test keeps the two equal. */
export const suggestionsUser = "hr-suggestions";

/** Suggestions a person may send in one UTC day. */
export const dailySuggestionLimit = 5;
/**
 * Suggestions a person may have waiting at once, checked in the transaction. Sends on one UTC day
 * all write that day's count, so they conflict and run one after another; only sends either side
 * of midnight, on two days' counts, can pass it, by one.
 */
export const waitingSuggestionLimit = 10;

export class SuggestionServiceError extends Error {
  constructor(
    readonly code:
      | "not_authorized"
      | "not_found"
      | "invalid_input"
      | "already_waiting"
      | "daily_limit"
      | "waiting_limit"
      | "not_pending"
      | "busy",
    message: string,
  ) {
    super(message);
    this.name = "SuggestionServiceError";
  }
}

const fail = (code: SuggestionServiceError["code"], message: string): never => {
  throw new SuggestionServiceError(code, message);
};

export type SuggestionInput = { reason: string; wording: string | null };

export type SuggestionService = {
  /** Sends a suggestion for the FAQ; the new suggestion's id. */
  suggest(
    user: ActingUser,
    faqId: string,
    input: SuggestionInput,
    options: { requestId: string },
  ): Promise<{ id: string }>;
  /** Withdraws the member's own waiting suggestion. */
  withdraw(user: ActingUser, id: string, options: { requestId: string }): Promise<void>;
};

const dayMs = 86_400_000;
const retentionMs = suggestionRetentionDays * dayMs;
/** How long a day's count is kept: past its day, plus a day's margin. */
const countKeptMs = 2 * dayMs;
/** How often a transaction that met a duplicate key is run again before it gives up. */
const duplicateRetries = 2;
/** More than any person can have: 5 a day for 90 days, and a race's few. */
const waitingReadLimit = 1_000;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const objectIdPattern = /^[0-9a-f]{24}$/;
/** An FAQ a member can read: published, not merged into another. */
const published = { status: { $in: ["active", "needs_review"] } };

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const utcDay = (at: Date) => new Date(Math.floor(at.getTime() / dayMs) * dayMs);
/** A day's count key: a hash of the account and the day, so it holds no plain account id. */
export const countKeyOf = (authUserId: string, day: Date) =>
  sha256(`suggestions:${authUserId}:${day.toISOString().slice(0, 10)}`);

/** Text as typed, with Windows line ends made plain, then trimmed; line breaks are allowed. */
function words(value: unknown, field: string, max: number, required: boolean): string | null {
  if (value === null || value === undefined) {
    return required ? fail("invalid_input", `A ${field} is required.`) : null;
  }
  if (typeof value !== "string") return fail("invalid_input", `The ${field} must be text.`);
  const text = value.replace(/\r\n?/g, "\n").trim();
  if (text.length === 0) {
    return required ? fail("invalid_input", `A ${field} is required.`) : null;
  }
  if (text.length > max) {
    return fail("invalid_input", `The ${field} is longer than ${max} characters.`);
  }
  if (textProblem(text, true) !== null) {
    return fail("invalid_input", `The ${field} has characters that aren't allowed.`);
  }
  return text;
}

function faqIdOf(value: unknown): ObjectId {
  if (typeof value !== "string" || !objectIdPattern.test(value)) {
    return fail("invalid_input", "The FAQ id is not a valid id.");
  }
  return new ObjectId(value);
}

function requestIdOf(options: { requestId?: unknown } | undefined): string {
  const value = options?.requestId;
  if (typeof value !== "string" || value.length < 1 || value.length > 100) {
    return fail("invalid_input", "A request id is required.");
  }
  return value;
}

type Member = {
  authUserId: string;
  personId: unknown;
  role: "employee" | "manager";
  departmentId: string | null;
};

/**
 * Loads the acting user in the transaction: an active member who isn't HR, whose person is
 * current. HR staff change FAQs themselves, so they don't suggest. Only the fields the checks need
 * are read.
 */
async function loadMember(tx: SuggestionTx, user: ActingUser): Promise<Member> {
  const authUserId = user?.authUserId;
  if (typeof authUserId !== "string" || !userIdPattern.test(authUserId)) {
    return fail("not_authorized", "The acting user id is not a valid account id.");
  }
  const membership = await tx.memberships.findOne(
    { _id: authUserId },
    { projection: { status: 1, role: 1, personId: 1 } },
  );
  if (membership?.status !== "active") {
    return fail("not_authorized", "Only active members may suggest a change.");
  }
  if (membership.role !== "employee" && membership.role !== "manager") {
    return fail("not_authorized", "HR members change FAQs themselves.");
  }
  const person = await tx.people.findOne(
    { _id: membership.personId, ...currentPeople },
    { projection: { departmentId: 1 } },
  );
  if (!person) return fail("not_authorized", "The acting user has no current person record.");
  return {
    authUserId,
    personId: person._id,
    role: membership.role,
    departmentId: person.departmentId == null ? null : String(person.departmentId),
  };
}

const actorOf = (member: Member) => ({
  kind: "person" as const,
  personId: member.personId,
  authUserId: member.authUserId,
  role: member.role,
});

/** Refuses a client that is not authenticated as the suggestion user of `database`. */
function assertSuggestionsClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== suggestionsUser || credentials.source !== database) {
    throw new Error("The suggestion service must connect as the suggestion user of its database.");
  }
}

type Dependencies = {
  client: MongoClient;
  database: string;
  transactionTimeLimitMs?: number;
  /** The clock; tests set it to act on another day or past an expiry. */
  now?: () => Date;
};

export function createSuggestionService({
  client,
  database,
  transactionTimeLimitMs,
  now = () => new Date(),
}: Dependencies): SuggestionService {
  assertSuggestionsClient(client, database);

  async function transact<T>(work: (tx: SuggestionTx) => Promise<T>): Promise<T> {
    try {
      return await inSuggestionTransaction(
        client,
        database,
        work,
        transactionTimeLimitMs === undefined ? {} : { timeLimitMs: transactionTimeLimitMs },
      );
    } catch (error) {
      if (isServerError(error, errorCodes.documentValidationFailure)) {
        fail("invalid_input", "The suggestion does not match the record's rules.");
      }
      if (error instanceof TransactionTimeLimit) {
        fail("busy", "Many suggestions are being made at once; try again shortly.");
      }
      throw error;
    }
  }

  /**
   * Runs a transaction again from the start after a duplicate key, which aborts it: two
   * suggestions taking the same attempt, two first counts of the day, or two withdrawals at once.
   * (Two at once more often meet as a write conflict, which the transaction itself retries.) The
   * rerun sees what the other committed and refuses as it should. When `limited` says the day's
   * count, read afresh, has reached the limit, it is daily_limit: the person is at the limit
   * whichever key was met. When the retries run out, busy, never a limit no one reached.
   */
  async function retried<T>(work: () => Promise<T>, limited?: () => Promise<boolean>) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        if (!isServerError(error, errorCodes.duplicateKey)) throw error;
        if (limited && (await limited())) {
          fail("daily_limit", "The daily number of suggestions has been reached.");
        }
        if (attempt >= duplicateRetries) {
          fail("busy", "Many suggestions were made at once; try again.");
        }
      }
    }
  }

  /** The member's waiting suggestions among `outlines`: those with no withdrawal. */
  async function waiting(tx: SuggestionTx, outlines: { _id: unknown }[]): Promise<unknown[]> {
    if (outlines.length === 0) return [];
    const ids = outlines.map((outline) => outline._id);
    const withdrawn = await tx.faqSuggestionWithdrawals.findMany(
      { _id: { $in: ids } },
      { limit: waitingReadLimit, projection: { _id: 1 } },
    );
    const gone = new Set(withdrawn.map((withdrawal) => String(withdrawal._id)));
    return ids.filter((id) => !gone.has(String(id)));
  }

  return {
    async suggest(user, faqIdText, input, options) {
      const requestId = requestIdOf(options);
      const faqId = faqIdOf(faqIdText);
      const reason = words(input?.reason, "reason", suggestionLimits.reason, true) as string;
      const wording = words(input?.wording, "wording", suggestionLimits.wording, false);
      let suggester: string | null = null;
      const at = now();
      const day = utcDay(at);

      return retried(
        () =>
          transact(async (tx) => {
            const member = await loadMember(tx, user);
            suggester = member.authUserId;
            const faq = await tx.faqs.findOne(
              { _id: faqId, ...published },
              { projection: { audiences: 1, "current.number": 1 } },
            );
            const audiences = Array.isArray(faq?.audiences) ? faq.audiences.map(String) : [];
            // A published FAQ always has a current version; one without reads as no FAQ.
            if (!faq || !Number.isInteger(faq.current?.number) || !canOpenFaq(member, audiences)) {
              return fail("not_found", "There is no such FAQ to suggest a change to.");
            }
            // Pending and unexpired, for this FAQ and in all; a withdrawn one no longer waits.
            const live = {
              authUserId: member.authUserId,
              state: "pending",
              expiresAt: { $gt: at },
            };
            const forFaq = await tx.faqSuggestions.findMany(
              { ...live, faqId },
              { limit: waitingReadLimit, projection: { _id: 1 } },
            );
            if ((await waiting(tx, forFaq)).length > 0) {
              return fail("already_waiting", "A suggestion for this FAQ is already waiting.");
            }
            const all = await tx.faqSuggestions.findMany(live, {
              limit: waitingReadLimit,
              projection: { _id: 1 },
            });
            if ((await waiting(tx, all)).length >= waitingSuggestionLimit) {
              return fail("waiting_limit", "Too many suggestions are waiting.");
            }
            // Every suggestion of the day writes this one document, so two at the limit's edge
            // conflict and one is rerun; at the limit the upsert meets the key and is refused.
            await tx.suggestionCounts.updateOne(
              { _id: countKeyOf(member.authUserId, day), count: { $lt: dailySuggestionLimit } },
              {
                $inc: { count: 1 },
                $setOnInsert: { expiresAt: new Date(day.getTime() + countKeptMs) },
              },
              { upsert: true },
            );
            const [latest] = await tx.faqSuggestions.findMany(
              { authUserId: member.authUserId, faqId },
              { limit: 1, sort: { attempt: -1 }, projection: { attempt: 1 } },
            );
            const seen = Number(faq.current?.number);
            const id = randomUUID();
            const expiresAt = new Date(at.getTime() + retentionMs);
            await tx.faqSuggestions.insertOne({
              _id: id,
              faqId,
              faqVersionNumber: seen,
              authUserId: member.authUserId,
              personId: member.personId,
              attempt: latest ? Number(latest.attempt) + 1 : 0,
              state: "pending",
              createdAt: at,
              expiresAt,
            });
            await tx.faqSuggestionTexts.insertOne({
              _id: id,
              reason,
              wording,
              decisionNote: null,
              expiresAt,
            });
            // The words stay out of the audit event; it says only what was suggested on.
            await tx.auditEvents.insertOne({
              at,
              actor: actorOf(member),
              action: "suggestions.submitted",
              target: { type: "faq_suggestion", id },
              before: null,
              after: { state: "pending", faqId, faqVersionNumber: seen },
              requestId,
            });
            return { id };
          }),
        async () =>
          suggester !== null &&
          (await transact(async (tx) => {
            const counted = await tx.suggestionCounts.findOne(
              { _id: countKeyOf(suggester as string, day) },
              { projection: { count: 1 } },
            );
            return Number(counted?.count ?? 0) >= dailySuggestionLimit;
          })),
      );
    },

    // A withdrawal and HR's decision write different documents, so both can commit at the same
    // moment; the decision then stands, and the member's list shows it.
    async withdraw(user, id, options) {
      const requestId = requestIdOf(options);
      if (typeof id !== "string" || !uuidPattern.test(id)) {
        return fail("invalid_input", "The suggestion id is not a valid id.");
      }
      await retried(() =>
        transact(async (tx) => {
          const member = await loadMember(tx, user);
          const at = now();
          const outline = await tx.faqSuggestions.findOne(
            { _id: id, authUserId: member.authUserId },
            { projection: { state: 1, expiresAt: 1 } },
          );
          // Someone else's suggestion reads as no suggestion at all.
          if (!outline) return fail("not_found", "There is no such suggestion.");
          const expired = !(outline.expiresAt instanceof Date) || outline.expiresAt <= at;
          if (outline.state !== "pending" || expired) {
            return fail("not_pending", "The suggestion is no longer waiting.");
          }
          if (await tx.faqSuggestionWithdrawals.findOne({ _id: id }, { projection: { _id: 1 } })) {
            return fail("not_pending", "The suggestion was already withdrawn.");
          }
          await tx.faqSuggestionWithdrawals.insertOne({
            _id: id,
            authUserId: member.authUserId,
            at,
          });
          await tx.auditEvents.insertOne({
            at,
            actor: actorOf(member),
            action: "suggestions.withdrawn",
            target: { type: "faq_suggestion", id },
            before: { state: "pending" },
            after: { state: "withdrawn" },
            requestId,
          });
        }),
      );
    },
  };
}

let shared: SuggestionService | undefined;

/** The service over the suggestion user's connection, created once per process. */
export function suggestionService(
  env: Record<string, string | undefined> = process.env,
): SuggestionService {
  if (!shared) {
    if (!env.MONGODB_SUGGESTIONS_URL) throw new Error("MONGODB_SUGGESTIONS_URL must be set.");
    const { url, database } = readDataConfig({
      MONGODB_URL: env.MONGODB_SUGGESTIONS_URL,
      MONGODB_DATABASE: env.MONGODB_DATABASE,
    });
    shared = createSuggestionService({ client: createMongoClient(url), database });
  }
  return shared;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
