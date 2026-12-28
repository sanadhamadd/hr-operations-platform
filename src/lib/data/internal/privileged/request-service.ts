import { createHash, randomBytes, randomUUID } from "node:crypto";

import { ObjectId, type MongoClient } from "mongodb";

import type { Answers, Field } from "@/lib/forms/fields";
import { utcDayOf, validateAnswers, wholeForm, type ProblemCode } from "@/lib/forms/validate";

import { formAudiencesFor, matchesForm } from "../audience-match";
import { readDataConfig } from "../config";
import { createMongoClient, errorCodes, isServerError } from "../connection";
import type { ActingUser } from "./people-service";
import { currentPeople, userIdPattern } from "./rules";
import { inRequestTransaction, TransactionTimeLimit, type RequestTx } from "./transaction";

/*
 * The writer of drafts and requests, and the only module that reads MONGODB_REQUESTS_URL. Every
 * call is one transaction that first checks the acting member again. A draft is its owner's alone
 * until it is submitted, so saving and discarding one is neither audited nor sent to the outbox.
 */

/** The request database user, as setup.ts creates it; a data test keeps the two equal. */
export const requestsUser = "hr-requests";

export class RequestServiceError extends Error {
  constructor(
    readonly code:
      | "not_authorized"
      | "invalid_input"
      | "not_found"
      | "form_changed"
      | "conflict"
      | "busy"
      | "rate_limited",
    message: string,
    /** For invalid_input: the problem with each field, by key. Never the values given. */
    readonly problems?: Readonly<Record<string, ProblemCode>>,
  ) {
    super(message);
    this.name = "RequestServiceError";
  }
}

const fail = (
  code: RequestServiceError["code"],
  message: string,
  problems?: Record<string, ProblemCode>,
): never => {
  throw new RequestServiceError(code, message, problems);
};

export type Draft = {
  draftId: string;
  formId: string;
  /** The form version the values were last saved on. */
  formVersionId: string;
  /**
   * True when the form has been republished since: the values belong to an older version, so the
   * page shows them on the current one for the member to review before saving or submitting.
   */
  needsReview: boolean;
  values: Answers;
  version: number;
  /** The last counted save: at most uncountedSaveMs before the latest save. */
  updatedAt: Date;
};

export type RequestService = {
  /**
   * The acting member's own draft of a form they may still use, or null. An expired draft, or one
   * of a form that is retired or no longer for this member, is null: the same check as a save.
   */
  myDraft(user: ActingUser, formId: string): Promise<Draft | null>;
  /**
   * Saves the acting member's draft of a form they may use, on its current version. `version` is
   * null to start a draft, or the version the member last saw: a newer one is a conflict.
   */
  saveDraft(
    user: ActingUser,
    input: { formId: string; formVersionId: string; values: unknown; version: number | null },
  ): Promise<{ draftId: string; version: number }>;
  /** Removes the acting member's draft at `version`; an absent draft is already discarded. */
  discardDraft(user: ActingUser, formId: string, version: number): Promise<void>;
};

const dayMs = 86_400_000;
/** How long a draft is kept after its last save. */
export const draftLifetimeMs = 30 * dayMs;
/** Saves this close to the draft's last counted save aren't counted against the daily limit. */
export const uncountedSaveMs = 5_000;
/** Each member's counted draft saves per UTC day. */
export const defaultDailySaveLimit = 200;
/** How long a daily count is kept: past its day, plus a day. */
const dailyCountMs = 2 * dayMs;
const duplicateRetries = 2;

const objectIdPattern = /^[0-9a-f]{24}$/;
/** A form id as stored, or null when the text isn't one: an unknown id is just not found. */
const idOf = (value: unknown): ObjectId | null =>
  typeof value === "string" && objectIdPattern.test(value) ? new ObjectId(value) : null;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** A daily count's key: a hash of the account, the kind and the UTC day, never a plain id. */
const dailyKeyOf = (authUserId: string, kind: "save", day: string) =>
  sha256(`${authUserId}:${kind}:${day}`);

type Member = { authUserId: string; role: string; departmentId: string | null };

/** The acting member, checked again inside the transaction: active, with a current person. */
async function loadMember(tx: RequestTx, user: ActingUser): Promise<Member> {
  const authUserId = user?.authUserId;
  if (typeof authUserId !== "string" || !userIdPattern.test(authUserId)) {
    return fail("not_authorized", "The acting user id is not a valid account id.");
  }
  const membership = await tx.memberships.findOne(
    { _id: authUserId },
    { projection: { status: 1, role: 1, personId: 1 } },
  );
  if (membership?.status !== "active") {
    return fail("not_authorized", "Only active members may use forms.");
  }
  const person = await tx.people.findOne(
    { _id: membership.personId, ...currentPeople },
    { projection: { departmentId: 1 } },
  );
  if (!person) return fail("not_authorized", "The acting user has no current person record.");
  return {
    authUserId,
    role: String(membership.role),
    departmentId: person.departmentId ? String(person.departmentId) : null,
  };
}

/**
 * Whether the member may use a form with these audiences, by the shared form audience rule: "all",
 * their department, "managers" for a manager, "hr" for an HR member. HR have no wildcard here, so
 * nobody can draft a form the reads would hide from them.
 */
function mayUse(member: Member, audiences: readonly string[]): boolean {
  return matchesForm(formAudiencesFor(member), audiences);
}

/**
 * The form and its current version's fields, when the member may use it. A form that is unknown,
 * retired or not for this member is not_found alike, so none can be told apart.
 */
async function usableForm(tx: RequestTx, member: Member, formId: string) {
  return (await findUsableForm(tx, member, formId)) ?? fail("not_found", "No such form.");
}

/** As usableForm, with null for a form the member can't use. */
async function findUsableForm(tx: RequestTx, member: Member, formId: unknown) {
  const id = idOf(formId);
  const form = id
    ? await tx.forms.findOne({ _id: id }, { projection: { status: 1, current: 1 } })
    : null;
  const version =
    form?.status === "active"
      ? await tx.formVersions.findOne(
          { _id: form.current.versionId, formId: id },
          { projection: { audiences: 1, fields: 1 } },
        )
      : null;
  if (!form || !version || !mayUse(member, version.audiences as string[])) return null;
  return {
    formId: id!,
    versionId: String(form.current.versionId),
    fields: version.fields as Field[],
  };
}

/** Problems a draft may keep: a field not yet filled in, or not yet confirmed. */
const unfinished: ReadonlySet<ProblemCode> = new Set(["required", "must_confirm"]);

/**
 * A draft's values. The validator has no draft mode, so a draft drops the problems that only say a
 * field isn't finished (a required field left empty, half of a date range, a box not yet ticked)
 * along with those fields' values. Every other problem refuses the save, so a draft never holds a
 * value a submit would refuse for what it is.
 */
function draftValues(fields: readonly Field[], input: unknown, today: string): Answers {
  // A valid draft has at most one key per field: anything larger is refused before it is walked.
  if (input !== null && typeof input === "object") {
    let keys = 0;
    for (const key in input) {
      if (Object.hasOwn(input, key) && ++keys > fields.length) {
        return fail("invalid_input", "Some answers aren't accepted.", {
          [wholeForm]: "unknown_field",
        });
      }
    }
  }
  const first = validateAnswers(fields, input, today);
  if (first.ok) return first.values;
  const keys = Object.keys(first.problems);
  if (keys.some((key) => key === wholeForm || !unfinished.has(first.problems[key]))) {
    const refused = Object.fromEntries(
      keys
        .filter((key) => !unfinished.has(first.problems[key]))
        .map((key) => [key, first.problems[key]]),
    );
    return fail("invalid_input", "Some answers aren't accepted.", refused);
  }
  const unfinishedKeys = new Set(keys);
  const kept = Object.fromEntries(
    Object.entries(input as Record<string, unknown>).filter(([key]) => !unfinishedKeys.has(key)),
  );
  const optional = fields.map((field) =>
    unfinishedKeys.has(field.key) ? ({ ...field, required: false } as Field) : field,
  );
  const second = validateAnswers(optional, kept, today);
  if (!second.ok) return fail("invalid_input", "Some answers aren't accepted.", second.problems);
  return second.values;
}

/** Refuses a client that is not authenticated as the request user of `database`. */
function assertRequestsClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== requestsUser || credentials.source !== database) {
    throw new Error("The request service must connect as the request user of its database.");
  }
}

type Dependencies = {
  client: MongoClient;
  database: string;
  transactionTimeLimitMs?: number;
  /** The clock; tests move it. */
  now?: () => Date;
  /** Counted draft saves per member per UTC day; tests set a small one. */
  dailySaveLimit?: number;
};

export function createRequestService({
  client,
  database,
  transactionTimeLimitMs,
  now = () => new Date(),
  dailySaveLimit = defaultDailySaveLimit,
}: Dependencies): RequestService {
  assertRequestsClient(client, database);

  /** One transaction. A duplicate key is passed on as it is, for `retried` to judge. */
  async function transact<T>(work: (tx: RequestTx) => Promise<T>): Promise<T> {
    try {
      return await inRequestTransaction(
        client,
        database,
        work,
        transactionTimeLimitMs === undefined ? {} : { timeLimitMs: transactionTimeLimitMs },
      );
    } catch (error) {
      if (isServerError(error, errorCodes.documentValidationFailure)) {
        fail("invalid_input", "The draft does not match the record's rules.");
      }
      if (error instanceof TransactionTimeLimit) {
        fail("busy", "Many changes are being made at once; try again shortly.");
      }
      throw error;
    }
  }

  /**
   * Runs a transaction again after a duplicate key, which aborts it: the first counted save of the
   * day by two tabs at once, a count already at the limit, or two first saves of one draft. When
   * the count, read afresh, has reached the limit, the save is rate_limited; once the retries run
   * out it is a conflict, so no one under the limit is told they reached it.
   */
  async function retried<T>(work: () => Promise<T>, limited: () => Promise<boolean>) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        if (!isServerError(error, errorCodes.duplicateKey)) throw error;
        if (await limited()) fail("rate_limited", "The daily number of draft saves is reached.");
        if (attempt >= duplicateRetries) fail("conflict", "The draft changed; open it again.");
      }
    }
  }

  /** The member's live draft of the form: not expired at `at`. */
  async function liveDraft(tx: RequestTx, authUserId: string, formId: unknown, at: Date) {
    const draft = await tx.requestDrafts.findOne({ ownerId: authUserId, formId });
    return draft && (draft.expiresAt as Date) > at ? draft : null;
  }

  return {
    async myDraft(user, formId) {
      return transact(async (tx) => {
        const member = await loadMember(tx, user);
        const form = await findUsableForm(tx, member, formId);
        if (!form) return null;
        const draft = await liveDraft(tx, member.authUserId, form.formId, now());
        if (!draft) return null;
        return {
          draftId: String(draft._id),
          formId: String(draft.formId),
          formVersionId: String(draft.formVersionId),
          needsReview: String(draft.formVersionId) !== form.versionId,
          values: draft.values as Answers,
          version: Number(draft.version),
          updatedAt: draft.updatedAt as Date,
        };
      });
    },

    async saveDraft(user, input) {
      const { version } = input;
      if (version !== null && (!Number.isSafeInteger(version) || version < 1)) {
        fail("invalid_input", "The draft version is not a positive whole number.");
      }
      let owner: string | null = null;
      const day = () => utcDayOf(now());
      return retried(
        () =>
          transact(async (tx) => {
            const at = now();
            const member = await loadMember(tx, user);
            owner = member.authUserId;
            const form = await usableForm(tx, member, input.formId);
            if (input.formVersionId !== form.versionId) {
              fail("form_changed", "The form has changed; review your answers on the new version.");
            }
            const values = draftValues(form.fields, input.values, utcDayOf(at));
            const existing = await tx.requestDrafts.findOne({
              ownerId: member.authUserId,
              formId: form.formId,
            });
            const live = existing && (existing.expiresAt as Date) > at ? existing : null;
            if ((live ? Number(live.version) : null) !== version) {
              fail("conflict", "The draft changed in another window; open it again.");
            }

            // A save soon after the last counted one isn't counted, so autosave locks no one out.
            // updatedAt moves only on a counted save, so a chain of quick saves can't stay
            // uncounted forever. Every counted save of the day writes one document, so saves at
            // the limit's edge conflict.
            const counted =
              !live || at.getTime() - (live.updatedAt as Date).getTime() >= uncountedSaveMs;
            if (counted) {
              const today = utcDayOf(at);
              await tx.dailyCounts.updateOne(
                {
                  _id: dailyKeyOf(member.authUserId, "save", today),
                  count: { $lt: dailySaveLimit },
                },
                {
                  $inc: { count: 1 },
                  $setOnInsert: {
                    expiresAt: new Date(Date.parse(`${today}T00:00:00Z`) + dailyCountMs),
                  },
                },
                { upsert: true },
              );
            }

            const expiresAt = new Date(at.getTime() + draftLifetimeMs);
            if (live) {
              // The values were checked against the current version, so the draft now names it,
              // even when it was last saved on an older one (the page showed it for review).
              const { modifiedCount } = await tx.requestDrafts.updateOne(
                { _id: live._id, version },
                {
                  $set: {
                    values,
                    formVersionId: idOf(form.versionId),
                    expiresAt,
                    ...(counted ? { updatedAt: at } : {}),
                  },
                  $inc: { version: 1 },
                },
              );
              if (modifiedCount !== 1) fail("conflict", "The draft changed; open it again.");
              return { draftId: String(live._id), version: Number(version) + 1 };
            }
            // No draft, or only an expired one, which is replaced in this same write: the TTL's
            // lag never meets the one-draft-per-form key.
            const draftId = randomUUID();
            const fresh = {
              _id: draftId,
              formId: form.formId,
              formVersionId: idOf(form.versionId),
              ownerId: member.authUserId,
              values,
              version: 1,
              submitKey: randomBytes(16).toString("hex"),
              updatedAt: at,
              expiresAt,
            };
            if (existing) {
              const { deletedCount } = await tx.requestDrafts.deleteOne({
                _id: existing._id,
                expiresAt: { $lte: at },
              });
              if (deletedCount !== 1) fail("conflict", "The draft changed; open it again.");
            }
            await tx.requestDrafts.insertOne(fresh);
            return { draftId, version: 1 };
          }),
        async () => {
          if (owner === null) return false;
          const count = await transact((tx) =>
            tx.dailyCounts.findOne(
              { _id: dailyKeyOf(owner!, "save", day()) },
              { projection: { count: 1 } },
            ),
          );
          return Number(count?.count ?? 0) >= dailySaveLimit;
        },
      );
    },

    async discardDraft(user, formId, version) {
      if (!Number.isSafeInteger(version) || version < 1) {
        fail("invalid_input", "The draft version is not a positive whole number.");
      }
      await transact(async (tx) => {
        const member = await loadMember(tx, user);
        const id = idOf(formId);
        if (!id) return;
        const draft = await liveDraft(tx, member.authUserId, id, now());
        if (!draft) return;
        const { deletedCount } = await tx.requestDrafts.deleteOne({ _id: draft._id, version });
        if (deletedCount !== 1) fail("conflict", "The draft changed in another window.");
      });
    },
  };
}

let shared: RequestService | undefined;

/** The service over the request user's connection, created once per process. */
export function requestService(
  env: Record<string, string | undefined> = process.env,
): RequestService {
  if (!shared) {
    if (!env.MONGODB_REQUESTS_URL) throw new Error("MONGODB_REQUESTS_URL must be set.");
    const { url, database } = readDataConfig({
      MONGODB_URL: env.MONGODB_REQUESTS_URL,
      MONGODB_DATABASE: env.MONGODB_DATABASE,
    });
    shared = createRequestService({ client: createMongoClient(url), database });
  }
  return shared;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
