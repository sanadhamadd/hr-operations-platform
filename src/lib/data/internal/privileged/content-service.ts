import { randomBytes, randomUUID } from "node:crypto";

import { ObjectId, type MongoClient } from "mongodb";

import { textProblem } from "@/lib/forms/fields";

import { readDataConfig } from "../config";
import { createMongoClient, errorCodes, isServerError } from "../connection";
import { policyLimits, sectionIdPattern, slugPattern } from "../migrations/0010-policies";
import { audienceKinds, faqLimits } from "../migrations/0011-faqs";
import { maxAskersPerEvent } from "../migrations/0027-notifications";
import { suggestionLimits } from "../migrations/0029-suggestions-and-access-events";
import {
  flaggableFilter,
  noneStale,
  staleLinksOf,
  staleSections,
  type StaleSections,
} from "../stale-sections";
import type { ActingUser } from "./people-service";
import { resolveOpenGroup } from "./resolve-group";
import {
  auditActor,
  currentPeople,
  fail,
  PeopleServiceError,
  userIdPattern,
  type Actor,
} from "./rules";
import {
  inContentTransaction,
  maxFindManyLimit,
  TransactionTimeLimit,
  type ContentTx,
} from "./transaction";

export { PeopleServiceError as ContentServiceError };

/*
 * The privileged writer of policies and FAQs, and the only module that reads
 * MONGODB_CONTENT_ADMIN_URL.
 * Any active HR member may write (the owner: HR admins control the content); the action that
 * calls publish also asks for a fresh second factor. Each operation is one transaction that
 * re-checks the acting user, guards the policy by its version, and writes its audit event and its
 * outbox record with the change, so a change is never recorded without happening or the reverse.
 *
 * Published text is a snapshot in policyVersions, and every FAQ change a snapshot in faqVersions;
 * this service may only insert into either, so history is never rewritten.
 */

/** The content admin database user, as setup.ts creates it; a data test keeps the two equal. */
export const contentAdminUser = "hr-content-admin";

export type SectionInput = { sectionId?: string; heading: string; body: string };
export type Section = { sectionId: string; heading: string; body: string };

/**
 * A policy change's options: the action's request id, which its audit event carries (and the FAQ
 * flags a publish makes). A caller without one, such as a seed, gets a fresh id per change.
 */
export type PolicyOptions = { requestId?: string };

export type ContentService = {
  /** A new policy with an empty draft. The slug is its address and never changes. */
  createPolicy(
    user: ActingUser,
    input: { slug: string; title: string },
    options?: PolicyOptions,
  ): Promise<{ policyId: string; version: number }>;
  /**
   * Replaces the policy's draft, creating it when there is none. A section without an id gets a
   * new one; a section with an id keeps it, and the id must already belong to this policy, so ids
   * stay stable from version to version and are never borrowed from another policy.
   */
  saveDraft(
    user: ActingUser,
    policyId: string,
    expectedVersion: number,
    input: { title: string; sections: readonly SectionInput[] },
    options?: PolicyOptions,
  ): Promise<{ version: number; sectionIds: string[] }>;
  /**
   * Publishes the draft as the next version; the previous one stays in the history. In the same
   * transaction, every unmerged FAQ linked to a section the draft changed or removed is marked
   * needs_review, with the links that went stale; any failure leaves both undone.
   */
  publish(
    user: ActingUser,
    policyId: string,
    expectedVersion: number,
    changeNote: string,
    options?: PolicyOptions,
  ): Promise<{ version: number; number: number; versionId: string; flaggedFaqIds: string[] }>;
  /** Drops the draft; the published version, if any, is unchanged. */
  discardDraft(
    user: ActingUser,
    policyId: string,
    expectedVersion: number,
    options?: PolicyOptions,
  ): Promise<{ version: number }>;
  /** A new FAQ, active, with its first version. */
  createFaq(
    user: ActingUser,
    input: FaqInput,
    options: { requestId: string },
  ): Promise<{ faqId: string; version: number; number: number }>;
  /**
   * Replaces the FAQ's content as its next version. Phrasings kept from the current FAQ keep who
   * added them and when; new ones are attributed to the acting user.
   */
  editFaq(
    user: ActingUser,
    faqId: string,
    expectedVersion: number,
    input: FaqInput,
    options: { reason: string; requestId: string },
  ): Promise<{ version: number; number: number }>;
  /**
   * Confirms that an FAQ marked needs_review is still right: it becomes active again, with a new
   * version of the same content, attributed to the acting user, saying which version it was
   * checked against. Editing an FAQ that needs review clears the mark the same way.
   */
  confirmFaq(
    user: ActingUser,
    faqId: string,
    expectedVersion: number,
    options: { requestId: string },
  ): Promise<{ version: number; number: number }>;
  /**
   * Makes the FAQ's next version a copy of version `number`, attributed to the acting user. No
   * version is ever changed; the restored one stays in the history as it was.
   */
  restoreFaq(
    user: ActingUser,
    faqId: string,
    expectedVersion: number,
    number: number,
    options: { reason: string; requestId: string },
  ): Promise<{ version: number; number: number }>;
  /**
   * Merges FAQ `faqId` into FAQ `intoId`, which survives. The survivor gains the merged FAQ's
   * question and phrasings, as phrasings it does not already have in the same words, and its
   * linked sections; its own question, answer, audiences and status stay. The merged FAQ becomes
   * merged, naming the survivor, and every FAQ already merged into it is re-pointed to the
   * survivor, so a merged id always leads to an unmerged FAQ in one step. Each FAQ changed gets a
   * version or an audit event, all under the action's request id. Neither FAQ may be merged
   * already, an FAQ is not merged into itself, and a result over the phrasing or link limits is
   * refused rather than cut. FAQs hold no ask counts yet, so there are none to move.
   */
  mergeFaq(
    user: ActingUser,
    faqId: string,
    expectedVersion: number,
    intoId: string,
    intoVersion: number,
    options: { reason: string; requestId: string },
  ): Promise<{ survivorId: string; version: number; number: number; repointed: string[] }>;
  /**
   * Moves the chosen phrasings of FAQ `faqId` to a new FAQ with the given question, answer,
   * audiences and links. `input.phrasings` must each be one of the source's phrasings; they keep
   * who added them and when. Both FAQs get a version saying where the phrasings went.
   */
  splitFaq(
    user: ActingUser,
    faqId: string,
    expectedVersion: number,
    input: FaqInput,
    options: { reason: string; requestId: string },
  ): Promise<{ faqId: string; version: number; number: number; sourceVersion: number }>;
  /**
   * Answers open question group `groupId` with a new FAQ, or with a new version of an existing
   * one at the version the editor opened, in one transaction: the FAQ is written as createFaq or
   * editFaq writes it, the group is resolved and its open key removed, and the askers whose words
   * are still kept and who can open the FAQ are named in question events, at most 500 to an event,
   * for the notifier to tell. `notTold` counts the askers with kept words who can't open it.
   */
  answerGroup(
    user: ActingUser,
    groupId: string,
    answer: GroupAnswer,
    options: { requestId: string },
  ): Promise<{ faqId: string; version: number; number: number; told: number; notTold: number }>;
  /**
   * Approves a waiting FAQ suggestion by HR's own edit of the FAQ, through the same write as
   * editFaq, at the version the editor opened; the suggester is told. The edit is of the
   * suggestion's FAQ, or of the FAQ it was merged into. Refused with SuggestionNotPending when the
   * suggestion was decided, withdrawn or has expired, and with "self_change" for the HR member's
   * own suggestion, by account or by person.
   */
  approveSuggestion(
    user: ActingUser,
    suggestionId: string,
    edit: SuggestionEdit,
    options: { requestId: string },
  ): Promise<{ faqId: string; version: number; number: number }>;
  /**
   * Rejects a waiting FAQ suggestion with HR's note, which the suggester reads while the words are
   * kept: until 90 days after they sent it, however late HR replies. Refused as approveSuggestion.
   */
  rejectSuggestion(
    user: ActingUser,
    suggestionId: string,
    note: string,
    options: { requestId: string },
  ): Promise<void>;
};

/** HR's edit approving a suggestion: the FAQ at the version the editor opened, and its reason. */
export type SuggestionEdit = { faqId: string; version: number; faq: FaqInput; reason: string };

/**
 * The suggestion no longer waits, so nothing was written: another HR member decided it, the
 * suggester withdrew it, or it passed its 90 days. A conflict, told apart by `state`, as each
 * page says something different.
 */
export class SuggestionNotPending extends PeopleServiceError {
  constructor(readonly state: "decided" | "withdrawn" | "expired") {
    super(
      "conflict",
      state === "decided"
        ? "Another HR member already decided this suggestion."
        : state === "withdrawn"
          ? "The employee withdrew this suggestion."
          : "This suggestion is past 90 days.",
    );
    this.name = "SuggestionNotPending";
  }
}

/**
 * The group was already resolved, by another answer or a close, so nothing was written. A
 * conflict, told apart from an FAQ changed meanwhile, whose page reloads differently.
 */
export class GroupAlreadyResolved extends PeopleServiceError {
  constructor() {
    super("conflict", "This question group was already resolved.");
    this.name = "GroupAlreadyResolved";
  }
}

/** A group's answer: a new FAQ, or an edit of an existing one at the version it was opened at. */
export type GroupAnswer =
  { faq: FaqInput } | { faqId: string; version: number; faq: FaqInput; reason: string };

/** How many questions, words or accounts one read of a group's askers takes. */
export const askerBatch = maxAskersPerEvent;

/** A count under this is not recorded in an audit event, as it is not shown. */
const smallCountMinimum = 5;

/**
 * Whether a member can open an FAQ with `audiences`: the FAQ audience rule over the member's role
 * and department, as readerAudiences gives it for a resolved viewer (a data test keeps the two
 * equal). HR read every FAQ; others read "all", their own department, and "managers" while they
 * manage.
 */
export function canOpenFaq(
  member: { role: string; departmentId: string | null },
  audiences: readonly string[],
): boolean {
  if (member.role === "hr") return true;
  const own = ["all"];
  if (member.departmentId) own.push(member.departmentId);
  if (member.role === "manager") own.push("managers");
  return audiences.some((audience) => own.includes(audience));
}

/** An FAQ's content as received. Anything else in the input is ignored. */
export type FaqInput = {
  question: string;
  answer: string;
  /** "all", "managers", "hr" or department ids. */
  audiences: readonly string[];
  phrasings: readonly string[];
  linkedSections: readonly { policyId: string; sectionId: string }[];
  /**
   * The id of one active form the FAQ suggests, or null for none. Left out, an edit keeps the
   * FAQ's current link and a new FAQ has none, so a caller that doesn't know about links never
   * clears one.
   */
  linkedForm?: string | null;
};

const text = (value: unknown, field: string, max: number): string => {
  if (typeof value !== "string") return fail("invalid_input", `${field} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return fail("invalid_input", `${field} is required.`);
  if (trimmed.length > max)
    return fail("invalid_input", `${field} is longer than ${max} characters.`);
  return trimmed;
};

export function parseSlug(value: unknown): string {
  const slug = typeof value === "string" ? value.trim() : "";
  const { min, max } = policyLimits.slug;
  if (slug.length < min || slug.length > max || !slugPattern.test(slug)) {
    return fail(
      "invalid_input",
      `slug must be ${min} to ${max} lowercase letters, digits and single hyphens.`,
    );
  }
  return slug;
}

export const parseTitle = (value: unknown) => text(value, "title", policyLimits.title);

/** Checks the sections' shape and limits; ids are checked against the policy in the transaction. */
export function parseSections(value: unknown): SectionInput[] {
  if (!Array.isArray(value)) return fail("invalid_input", "sections must be a list.");
  if (value.length > policyLimits.sections) {
    return fail("invalid_input", `A policy has at most ${policyLimits.sections} sections.`);
  }
  const seen = new Set<string>();
  return value.map((item: unknown, index) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return fail("invalid_input", `Section ${index + 1} is not a section.`);
    }
    const { sectionId, heading, body, ...rest } = item as Record<string, unknown>;
    if (Object.keys(rest).length > 0) {
      return fail("invalid_input", `Section ${index + 1} has fields it should not.`);
    }
    if (sectionId !== undefined) {
      if (typeof sectionId !== "string" || !sectionIdPattern.test(sectionId)) {
        return fail("invalid_input", `Section ${index + 1} has an invalid id.`);
      }
      if (seen.has(sectionId)) return fail("invalid_input", `Section ${index + 1} repeats an id.`);
      seen.add(sectionId);
    }
    return {
      ...(sectionId === undefined ? {} : { sectionId: sectionId as string }),
      heading: text(heading, `Section ${index + 1} heading`, policyLimits.heading),
      body: text(body, `Section ${index + 1} body`, policyLimits.body),
    };
  });
}

function parsePolicyId(value: unknown): ObjectId {
  if (typeof value !== "string" || !/^[0-9a-f]{24}$/.test(value)) {
    return fail("not_found", "No such policy.");
  }
  return new ObjectId(value);
}

function checkVersion(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1) {
    return fail("invalid_input", "expectedVersion must be a positive integer.");
  }
  return value as number;
}

const suggestionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function parseSuggestionId(value: unknown): string {
  if (typeof value !== "string" || !suggestionIdPattern.test(value)) {
    return fail("invalid_input", "The suggestion id is not a valid id.");
  }
  return value;
}

/** HR's note on a rejection: 1 to 1,000 characters by the shared text rule, line breaks allowed. */
function decisionNote(value: unknown): string {
  const note = text(
    typeof value === "string" ? value.replace(/\r\n?/g, "\n") : value,
    "note",
    suggestionLimits.decisionNote,
  );
  if (textProblem(note, true) !== null) {
    return fail("invalid_input", "The note has characters that aren't allowed.");
  }
  return note;
}

/**
 * Loads the acting user in the transaction and refuses anyone but an active HR member whose person
 * is current. Writing content needs no people.manage: any HR member may.
 */
async function loadActor(tx: ContentTx, user: ActingUser): Promise<Actor> {
  const authUserId = user?.authUserId;
  if (typeof authUserId !== "string" || !userIdPattern.test(authUserId)) {
    return fail("not_authorized", "The acting user id is not a valid account id.");
  }
  const membership = await tx.memberships.findOne({ _id: authUserId });
  if (membership?.status !== "active" || membership.role !== "hr") {
    return fail("not_authorized", "Only active HR members may change policies.");
  }
  const person = await tx.people.findOne({ _id: membership.personId, ...currentPeople });
  if (!person) return fail("not_authorized", "The acting user has no current person record.");
  return { personId: person._id, authUserId, role: "hr" };
}

/** Refuses a client that is not authenticated as the content admin user of `database`. */
function assertContentAdminClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== contentAdminUser || credentials.source !== database) {
    throw new Error("The content service must connect as the content admin user of its database.");
  }
}

type Dependencies = {
  client: MongoClient;
  database: string;
  /** How long one change may take, retries included; past it the caller gets "busy". */
  transactionTimeLimitMs?: number;
};

export function createContentService({
  client,
  database,
  transactionTimeLimitMs,
}: Dependencies): ContentService {
  assertContentAdminClient(client, database);

  async function transact<T>(work: (tx: ContentTx) => Promise<T>): Promise<T> {
    try {
      return await inContentTransaction(
        client,
        database,
        work,
        transactionTimeLimitMs === undefined ? {} : { timeLimitMs: transactionTimeLimitMs },
      );
    } catch (error) {
      if (isServerError(error, errorCodes.documentValidationFailure)) {
        fail("invalid_input", "The change does not match the record's rules.");
      }
      if (isServerError(error, errorCodes.duplicateKey)) {
        const slug = /slug/.test(String((error as Error).message));
        fail(
          "conflict",
          slug
            ? "Another policy already has this slug."
            : "The record changed meanwhile; reload it and try again.",
        );
      }
      if (error instanceof TransactionTimeLimit) {
        fail("busy", "Many changes are being made at once; try again shortly.");
      }
      throw error;
    }
  }

  /** The policy at the expected version, or a refusal naming why not. */
  async function policyAt(tx: ContentTx, policyId: ObjectId, expectedVersion: number) {
    const policy = await tx.policies.findOne({ _id: policyId });
    if (!policy) return fail("not_found", "No such policy.");
    if (policy.version !== expectedVersion) {
      return fail("conflict", "The policy changed meanwhile; reload it and try again.");
    }
    return policy;
  }

  /** Moves the policy to the next version, only if no one else has meanwhile. */
  async function advance(
    tx: ContentTx,
    policyId: ObjectId,
    expectedVersion: number,
    update: { $set: Record<string, unknown>; $unset?: Record<string, ""> },
  ): Promise<number> {
    const { matchedCount } = await tx.policies.updateOne(
      { _id: policyId, version: expectedVersion },
      { ...update, $inc: { version: 1 } },
    );
    if (matchedCount === 0)
      fail("conflict", "The policy changed meanwhile; reload it and try again.");
    return expectedVersion + 1;
  }

  /** Writes a change's audit event and its outbox record, in the change's transaction. */
  async function record(
    tx: ContentTx,
    actor: Actor,
    event: {
      action: string;
      policyId?: ObjectId;
      faqId?: ObjectId;
      before: Record<string, unknown> | null;
      after: Record<string, unknown>;
      kind:
        | "policy.created"
        | "policy.draft_saved"
        | "policy.published"
        | "policy.draft_discarded"
        | "faq.created"
        | "faq.edited"
        | "faq.restored"
        | "faq.flagged"
        | "faq.reviewed";
      versionId?: ObjectId;
      at: Date;
      /** The action's request id. */
      requestId: string;
    },
  ): Promise<void> {
    const target = event.faqId
      ? { type: "faq", id: event.faqId }
      : { type: "policy", id: event.policyId };
    await tx.auditEvents.insertOne({
      at: event.at,
      actor: auditActor(actor),
      action: event.action,
      target,
      before: event.before,
      after: event.after,
      requestId: event.requestId,
    });
    await tx.contentEvents.insertOne({
      kind: event.kind,
      sourceId: target.id,
      ...(event.versionId ? { versionId: event.versionId } : {}),
      at: event.at,
    });
  }

  /** The FAQ at the expected version, refusing a merged one, which only redirects. */
  async function faqAt(tx: ContentTx, faqId: ObjectId, expectedVersion: number) {
    const faq = await tx.faqs.findOne({ _id: faqId });
    if (!faq) return fail("not_found", "No such FAQ.");
    if (faq.version !== expectedVersion) {
      return fail("conflict", "The FAQ changed meanwhile; reload it and try again.");
    }
    if (faq.status === "merged") return fail("invalid_input", "A merged FAQ cannot be changed.");
    return faq;
  }

  /**
   * Re-points every FAQ merged into `from` at `to`, each audited, and returns their ids. All of
   * them or none: a merge that would leave some pointing at a merged FAQ is refused.
   */
  async function repoint(
    tx: ContentTx,
    actor: Actor,
    from: ObjectId,
    to: ObjectId,
    now: Date,
    requestId: string,
  ): Promise<ObjectId[]> {
    const filter = { mergedInto: from, status: "merged" };
    const faqs = await tx.faqs.findMany(filter, { limit: maxFindManyLimit, sort: { _id: 1 } });
    if (faqs.length === maxFindManyLimit && (await tx.faqs.countDocuments(filter)) > faqs.length) {
      fail("invalid_input", "Too many FAQs were merged into this one to re-point safely.");
    }
    for (const faq of faqs) {
      const { matchedCount } = await tx.faqs.updateOne(
        { _id: faq._id, version: faq.version, mergedInto: from },
        { $set: { mergedInto: to, updatedAt: now }, $inc: { version: 1 } },
      );
      if (matchedCount === 0) fail("conflict", "A merged FAQ changed meanwhile; merge again.");
      await record(tx, actor, {
        action: "faq.repoint",
        faqId: faq._id,
        before: { version: faq.version, mergedInto: String(from) },
        after: { version: faq.version + 1, mergedInto: String(to) },
        kind: "faq.edited",
        at: now,
        requestId,
      });
    }
    return faqs.map((faq) => faq._id);
  }

  /**
   * Marks needs_review every unmerged FAQ linking one of the policy's stale sections, adding the
   * stale links to any it already had. The content is unchanged, so no FAQ version is written,
   * but the FAQ's version moves on, so a form opened before the publish gets a conflict.
   */
  async function flagStaleFaqs(
    tx: ContentTx,
    actor: Actor,
    policyId: ObjectId,
    stale: StaleSections,
    policyVersionId: ObjectId,
    now: Date,
    requestId: string,
  ): Promise<ObjectId[]> {
    if (noneStale(stale)) return [];
    const filter = flaggableFilter(policyId, stale);
    const faqs = await tx.faqs.findMany(filter, { limit: maxFindManyLimit, sort: { _id: 1 } });
    // Flagging only some of them would hide the rest, so a publish that reaches more is refused.
    if (faqs.length === maxFindManyLimit && (await tx.faqs.countDocuments(filter)) > faqs.length) {
      fail("invalid_input", "This publish would flag too many FAQs at once to record safely.");
    }
    for (const faq of faqs) {
      const links = staleLinksOf(faq.linkedSections as Link[], policyId, stale);
      const earlier = ((faq.review as { staleSections?: Link[] } | undefined)?.staleSections ??
        []) as Link[];
      const key = (link: Link) => `${String(link.policyId)}:${link.sectionId}`;
      const staleSections = [
        ...new Map([...earlier, ...links].map((link) => [key(link), link])).values(),
      ].map((link) => ({ policyId: link.policyId, sectionId: link.sectionId }));
      const { matchedCount } = await tx.faqs.updateOne(
        { _id: faq._id, version: faq.version },
        {
          $set: {
            status: "needs_review",
            review: { staleSections, policyVersionId, flaggedAt: now },
            updatedAt: now,
          },
          $inc: { version: 1 },
        },
      );
      if (matchedCount === 0) {
        fail("conflict", "An FAQ linked to this policy changed meanwhile; publish again.");
      }
      await record(tx, actor, {
        action: "faq.flag_stale",
        faqId: faq._id,
        before: { version: faq.version, status: faq.status },
        after: {
          version: faq.version + 1,
          status: "needs_review",
          staleSections: links.map((link) => link.sectionId),
          policyVersionId,
        },
        kind: "faq.flagged",
        at: now,
        requestId,
      });
    }
    return faqs.map((faq) => faq._id);
  }

  /**
   * Inserts the FAQ's next snapshot and moves the FAQ to it, only if no one else has meanwhile.
   * The unique { faqId, number } index refuses a second snapshot of the same number as well.
   */
  async function writeVersion(
    tx: ContentTx,
    faq: { _id: ObjectId; version: number; current: { number: number } },
    snapshot: Snapshot,
    meta: {
      actor: Actor;
      reason: string;
      kind: "edit" | "restore" | "merge" | "split";
      at: Date;
      /** Whether this version is the review of an FAQ marked needs_review, ending the mark. */
      reviewed?: boolean;
      /** A review mark the FAQ takes on with this version, replacing any it had. */
      review?: Review;
    },
  ): Promise<{ versionId: ObjectId; version: number; number: number }> {
    const number = faq.current.number + 1;
    const versionId = new ObjectId();
    await tx.faqVersions.insertOne({
      _id: versionId,
      faqId: faq._id,
      number,
      snapshot,
      changedBy: meta.actor.authUserId,
      reason: meta.reason,
      kind: meta.kind,
      at: meta.at,
    });
    const { matchedCount } = await tx.faqs.updateOne(
      { _id: faq._id, version: faq.version },
      meta.reviewed
        ? {
            $set: {
              ...snapshot,
              current: { versionId, number },
              status: "active",
              updatedAt: meta.at,
            },
            $unset: { review: "" },
            $inc: { version: 1 },
          }
        : {
            $set: {
              ...snapshot,
              current: { versionId, number },
              ...(meta.review ? { status: "needs_review", review: meta.review } : {}),
              updatedAt: meta.at,
            },
            $inc: { version: 1 },
          },
    );
    if (matchedCount === 0) fail("conflict", "The FAQ changed meanwhile; reload it and try again.");
    return { versionId, version: faq.version + 1, number };
  }

  /** Writes a new active FAQ with its first version, audited. Returns its id and audiences. */
  async function insertFaq(tx: ContentTx, actor: Actor, parsed: ParsedFaq, requestId: string) {
    await checkReferences(tx, parsed);
    await checkLinkedForm(tx, parsed.linkedForm ?? null, null);
    const now = new Date();
    const snapshot = withPhrasings(parsed, [], actor, now);
    const faqId = new ObjectId();
    const versionId = new ObjectId();
    await tx.faqVersions.insertOne({
      _id: versionId,
      faqId,
      number: 1,
      snapshot,
      changedBy: actor.authUserId,
      reason: "Created",
      kind: "create",
      at: now,
    });
    await tx.faqs.insertOne({
      _id: faqId,
      ...snapshot,
      status: "active",
      current: { versionId, number: 1 },
      createdBy: actor.authUserId,
      createdAt: now,
      updatedAt: now,
      version: 1,
    });
    await record(tx, actor, {
      action: "faq.create",
      faqId,
      before: null,
      after: { version: 1, number: 1 },
      kind: "faq.created",
      versionId,
      at: now,
      requestId,
    });
    return { faqId, audiences: snapshot.audiences as readonly string[] };
  }

  /**
   * Writes the FAQ's next version at the expected version, audited. Phrasings kept keep who added
   * them and when. Returns the new version and number and the FAQ's audiences.
   */
  async function updateFaq(
    tx: ContentTx,
    actor: Actor,
    faqId: ObjectId,
    expectedVersion: number,
    parsed: ParsedFaq,
    { reason, requestId }: { reason: string; requestId: string },
  ) {
    const faq = await faqAt(tx, faqId, expectedVersion);
    await checkReferences(tx, parsed);
    const current = contentOf(faq);
    const now = new Date();
    const snapshot = withPhrasings(
      parsed,
      faq.phrasings as Phrasing[],
      actor,
      now,
      current.linkedForm,
    );
    await checkLinkedForm(tx, snapshot.linkedForm, current.linkedForm);
    const changed = contentKeys.filter(
      (key) => JSON.stringify(snapshot[key]) !== JSON.stringify(current[key]),
    );
    const reviewed = faq.status === "needs_review";
    const written = await writeVersion(tx, faq as never, snapshot, {
      actor,
      reason,
      kind: "edit",
      at: now,
      reviewed,
    });
    await record(tx, actor, {
      action: "faq.edit",
      faqId,
      before: { version: expectedVersion, number: faq.current.number, status: faq.status },
      after: {
        version: written.version,
        number: written.number,
        changed,
        status: "active",
      },
      kind: "faq.edited",
      versionId: written.versionId,
      at: now,
      requestId,
    });
    return {
      version: written.version,
      number: written.number,
      audiences: snapshot.audiences as readonly string[],
    };
  }

  /**
   * The suggestion, if it still waits for a decision and isn't the acting HR member's own: by
   * account, or by person, for someone who suggested as an employee and joined HR later or
   * holds a second account. Only the fields a decision needs are read.
   */
  async function waitingSuggestion(tx: ContentTx, actor: Actor, id: string, at: Date) {
    const outline = await tx.faqSuggestions.findOne(
      { _id: id },
      { projection: { faqId: 1, authUserId: 1, personId: 1, state: 1, expiresAt: 1 } },
    );
    if (!outline) return fail("not_found", "There is no such suggestion.");
    if (
      outline.authUserId === actor.authUserId ||
      String(outline.personId) === String(actor.personId)
    ) {
      return fail("self_change", "HR members can't decide their own suggestions.");
    }
    if (outline.state !== "pending") throw new SuggestionNotPending("decided");
    if (await tx.faqSuggestionWithdrawals.findOne({ _id: id }, { projection: { _id: 1 } })) {
      throw new SuggestionNotPending("withdrawn");
    }
    if (!(outline.expiresAt instanceof Date) || outline.expiresAt <= at) {
      throw new SuggestionNotPending("expired");
    }
    return outline;
  }

  /**
   * Records the decision on a waiting suggestion, only while it still waits, with its audit event
   * and the suggester's outbox event. Neither event carries the suggestion's words or HR's note.
   */
  async function decide(
    tx: ContentTx,
    actor: Actor,
    outline: Awaited<ReturnType<typeof waitingSuggestion>>,
    at: Date,
    requestId: string,
    decision: { state: "approved"; faqVersionAfter: number } | { state: "rejected" },
  ) {
    const decided = await tx.faqSuggestions.updateOne(
      { _id: outline._id, state: "pending", expiresAt: { $gt: at } },
      {
        $set: {
          ...decision,
          decidedAt: at,
          decidedBy: { personId: actor.personId, authUserId: actor.authUserId },
        },
      },
    );
    if (decided.matchedCount === 0) throw new SuggestionNotPending("decided");
    await tx.auditEvents.insertOne({
      at,
      actor: auditActor(actor),
      action: "suggestions.decided",
      target: { type: "faq_suggestion", id: outline._id },
      before: { state: "pending" },
      after: decision,
      requestId,
    });
    await tx.suggestionEvents.insertOne({
      _id: new ObjectId(),
      suggestionRef: outline._id,
      suggesterId: outline.authUserId,
      kind: decision.state,
      at,
    });
  }

  /**
   * The accounts that asked in group `groupId` and whose words are still kept at `at`, each once.
   * The group's questions and their words are read in batches by id, never one read per asker.
   * Of a question's words only the asker and the expiry are read. Each batch sorts the group's
   * question ids in memory (the group index has no id), which is tested to 1,200 askers; nothing
   * larger is proven.
   */
  async function keptAskers(tx: ContentTx, groupId: string, at: Date): Promise<string[]> {
    const askers = new Set<string>();
    let after: string | undefined;
    for (;;) {
      const questions = await tx.questions.findMany(
        after === undefined ? { groupId } : { groupId, _id: { $gt: after } },
        { limit: askerBatch, sort: { _id: 1 }, projection: { _id: 1 } },
      );
      if (questions.length === 0) break;
      const words = await tx.questionTexts.findMany(
        { _id: { $in: questions.map((question) => question._id) }, expiresAt: { $gt: at } },
        { limit: askerBatch, projection: { _id: 0, askedBy: 1, expiresAt: 1 } },
      );
      for (const kept of words) askers.add(String(kept.askedBy));
      if (questions.length < askerBatch) break;
      after = String(questions[questions.length - 1]._id);
    }
    return [...askers];
  }

  /** Those of `askers` whose account is active and who can open an FAQ with `audiences`. */
  async function askersWhoCanOpen(
    tx: ContentTx,
    askers: readonly string[],
    audiences: readonly string[],
  ): Promise<string[]> {
    const told: string[] = [];
    for (let start = 0; start < askers.length; start += askerBatch) {
      const batch = askers.slice(start, start + askerBatch);
      const members = await tx.memberships.findMany(
        { _id: { $in: batch }, status: "active" },
        { limit: batch.length, projection: { role: 1, personId: 1 } },
      );
      const people = await tx.people.findMany(
        { _id: { $in: members.map((member) => member.personId) }, ...currentPeople },
        { limit: members.length, projection: { departmentId: 1 } },
      );
      const departments = new Map(
        people.map((person) => [String(person._id), String(person.departmentId)]),
      );
      for (const member of members) {
        const departmentId = departments.get(String(member.personId));
        if (departmentId === undefined) continue;
        if (canOpenFaq({ role: String(member.role), departmentId }, audiences)) {
          told.push(String(member._id));
        }
      }
    }
    return told;
  }

  return {
    async createPolicy(user, input, options) {
      const requestId = optionalRequestId(options?.requestId);
      const slug = parseSlug(input?.slug);
      const title = parseTitle(input?.title);
      return transact(async (tx) => {
        const actor = await loadActor(tx, user);
        const now = new Date();
        const policyId = new ObjectId();
        await tx.policies.insertOne({
          _id: policyId,
          slug,
          title,
          draft: { title, sections: [], updatedBy: actor.authUserId, updatedAt: now },
          createdBy: actor.authUserId,
          createdAt: now,
          updatedAt: now,
          version: 1,
        });
        await record(tx, actor, {
          action: "policy.create",
          policyId,
          before: null,
          after: { slug, version: 1 },
          kind: "policy.created",
          requestId,
          at: now,
        });
        return { policyId: String(policyId), version: 1 };
      });
    },

    async saveDraft(user, policyIdInput, expectedVersionInput, input, options) {
      const requestId = optionalRequestId(options?.requestId);
      const policyId = parsePolicyId(policyIdInput);
      const expectedVersion = checkVersion(expectedVersionInput);
      const title = parseTitle(input?.title);
      const parsed = parseSections(input?.sections);
      return transact(async (tx) => {
        const actor = await loadActor(tx, user);
        const policy = await policyAt(tx, policyId, expectedVersion);
        // The ids this policy has ever used: in its draft and in every published version.
        const versions = await tx.policyVersions.findMany(
          { policyId },
          { limit: 1_000, projection: { "sections.sectionId": 1 } },
        );
        const known = new Set<string>(
          [policy.draft, ...versions].flatMap((holder) =>
            Array.isArray(holder?.sections)
              ? holder.sections.map((section: { sectionId: string }) => section.sectionId)
              : [],
          ),
        );
        const sections: Section[] = parsed.map((section) => {
          if (section.sectionId !== undefined && !known.has(section.sectionId)) {
            return fail("invalid_input", "A section id does not belong to this policy.");
          }
          return {
            sectionId: section.sectionId ?? randomBytes(8).toString("hex"),
            heading: section.heading,
            body: section.body,
          };
        });
        const now = new Date();
        const version = await advance(tx, policyId, expectedVersion, {
          $set: {
            draft: { title, sections, updatedBy: actor.authUserId, updatedAt: now },
            updatedAt: now,
          },
        });
        await record(tx, actor, {
          action: "policy.draft_save",
          policyId,
          before: { version: expectedVersion, hadDraft: Boolean(policy.draft) },
          after: { version, sections: sections.length },
          kind: "policy.draft_saved",
          requestId,
          at: now,
        });
        return { version, sectionIds: sections.map((section) => section.sectionId) };
      });
    },

    async publish(user, policyIdInput, expectedVersionInput, changeNoteInput, options) {
      const requestId = optionalRequestId(options?.requestId);
      const policyId = parsePolicyId(policyIdInput);
      const expectedVersion = checkVersion(expectedVersionInput);
      const changeNote = text(changeNoteInput, "changeNote", policyLimits.changeNote);
      return transact(async (tx) => {
        const actor = await loadActor(tx, user);
        const policy = await policyAt(tx, policyId, expectedVersion);
        const draft = policy.draft as { title: string; sections: Section[] } | undefined;
        if (!draft) return fail("invalid_input", "There is no draft to publish.");
        if (draft.sections.length === 0) {
          return fail("invalid_input", "A policy needs at least one section to be published.");
        }
        const previous = policy.published as { number: number; versionId: ObjectId } | undefined;
        const number = (previous?.number ?? 0) + 1;
        const now = new Date();
        const versionId = new ObjectId();
        // A previous version that cannot be read makes every linked FAQ stale, never none.
        const previousSections = previous
          ? (((await tx.policyVersions.findOne({ _id: previous.versionId }))?.sections ?? null) as
              Section[] | null)
          : null;
        const stale = staleSections(Boolean(previous), previousSections, draft.sections);
        await tx.policyVersions.insertOne({
          _id: versionId,
          policyId,
          number,
          title: draft.title,
          sections: draft.sections,
          changeNote,
          publishedBy: actor.authUserId,
          publishedAt: now,
        });
        const version = await advance(tx, policyId, expectedVersion, {
          $set: {
            title: draft.title,
            published: { versionId, number, publishedAt: now },
            updatedAt: now,
          },
          $unset: { draft: "" },
        });
        const flagged = await flagStaleFaqs(tx, actor, policyId, stale, versionId, now, requestId);
        await record(tx, actor, {
          action: "policy.publish",
          policyId,
          before: {
            version: expectedVersion,
            ...(previous ? { number: previous.number, versionId: previous.versionId } : {}),
          },
          after: { version, number, versionId, flaggedFaqs: flagged },
          kind: "policy.published",
          requestId,
          versionId,
          at: now,
        });
        return {
          version,
          number,
          versionId: String(versionId),
          flaggedFaqIds: flagged.map(String),
        };
      });
    },

    async discardDraft(user, policyIdInput, expectedVersionInput, options) {
      const requestId = optionalRequestId(options?.requestId);
      const policyId = parsePolicyId(policyIdInput);
      const expectedVersion = checkVersion(expectedVersionInput);
      return transact(async (tx) => {
        const actor = await loadActor(tx, user);
        const policy = await policyAt(tx, policyId, expectedVersion);
        if (!policy.draft) return fail("invalid_input", "There is no draft to discard.");
        const now = new Date();
        const version = await advance(tx, policyId, expectedVersion, {
          $set: { updatedAt: now },
          $unset: { draft: "" },
        });
        await record(tx, actor, {
          action: "policy.draft_discard",
          policyId,
          before: { version: expectedVersion },
          after: { version },
          kind: "policy.draft_discarded",
          requestId,
          at: now,
        });
        return { version };
      });
    },

    async createFaq(user, input, options) {
      const parsed = parseFaqInput(input);
      const requestId = parseRequestId(options?.requestId);
      return transact(async (tx) => {
        const actor = await loadActor(tx, user);
        const { faqId } = await insertFaq(tx, actor, parsed, requestId);
        return { faqId: String(faqId), version: 1, number: 1 };
      });
    },

    async editFaq(user, faqIdInput, expectedVersionInput, input, options) {
      const faqId = parseFaqId(faqIdInput);
      const expectedVersion = checkVersion(expectedVersionInput);
      const parsed = parseFaqInput(input);
      const reason = text(options?.reason, "reason", faqLimits.reason);
      const requestId = parseRequestId(options?.requestId);
      return transact(async (tx) => {
        const actor = await loadActor(tx, user);
        const written = await updateFaq(tx, actor, faqId, expectedVersion, parsed, {
          reason,
          requestId,
        });
        return { version: written.version, number: written.number };
      });
    },

    async answerGroup(user, groupId, answer, options) {
      const requestId = parseRequestId(options?.requestId);
      if (typeof answer !== "object" || answer === null) {
        return fail("invalid_input", "An answer needs an FAQ.");
      }
      const parsed = parseFaqInput(answer.faq);
      const edit =
        "faqId" in answer
          ? {
              faqId: parseFaqId(answer.faqId),
              version: checkVersion(answer.version),
              reason: text(answer.reason, "reason", faqLimits.reason),
            }
          : null;
      return transact(async (tx) => {
        const actor = await loadActor(tx, user);
        const at = new Date();
        const resolved = await resolveOpenGroup(tx, groupId, actor.authUserId, at);
        if ("refused" in resolved) {
          if (resolved.refused === "conflict") throw new GroupAlreadyResolved();
          return fail(resolved.refused, resolved.message);
        }
        const written = edit
          ? {
              faqId: edit.faqId,
              ...(await updateFaq(tx, actor, edit.faqId, edit.version, parsed, {
                reason: edit.reason,
                requestId,
              })),
            }
          : { ...(await insertFaq(tx, actor, parsed, requestId)), version: 1, number: 1 };
        const askers = await keptAskers(tx, groupId, at);
        const told = await askersWhoCanOpen(tx, askers, written.audiences);
        for (let start = 0; start < told.length; start += maxAskersPerEvent) {
          await tx.questionEvents.insertOne({
            kind: "group_answered",
            faqRef: written.faqId,
            askers: told.slice(start, start + maxAskersPerEvent),
            at,
          });
        }
        await tx.auditEvents.insertOne({
          at,
          actor: auditActor(actor),
          action: "questions.group_answered",
          target: { type: "question_group", id: groupId },
          before:
            resolved.count >= smallCountMinimum
              ? { state: "open", count: resolved.count }
              : { state: "open", countBand: "under_5" },
          after: { state: "resolved", faqId: written.faqId, version: written.version },
          requestId,
        });
        return {
          faqId: String(written.faqId),
          version: written.version,
          number: written.number,
          told: told.length,
          notTold: askers.length - told.length,
        };
      });
    },

    async approveSuggestion(user, suggestionIdInput, edit, options) {
      const suggestionId = parseSuggestionId(suggestionIdInput);
      const requestId = parseRequestId(options?.requestId);
      if (typeof edit !== "object" || edit === null) {
        return fail("invalid_input", "An approval needs the FAQ's edit.");
      }
      const faqId = parseFaqId(edit.faqId);
      const expectedVersion = checkVersion(edit.version);
      const parsed = parseFaqInput(edit.faq);
      const reason = text(edit.reason, "reason", faqLimits.reason);
      return transact(async (tx) => {
        const actor = await loadActor(tx, user);
        const at = new Date();
        const outline = await waitingSuggestion(tx, actor, suggestionId, at);
        // The edit is of the suggestion's FAQ, or of the one it was merged into: one hop.
        if (!faqId.equals(outline.faqId as ObjectId)) {
          const suggested = await tx.faqs.findOne(
            { _id: outline.faqId },
            { projection: { status: 1, mergedInto: 1 } },
          );
          const target = suggested?.status === "merged" ? (suggested.mergedInto as ObjectId) : null;
          if (!target?.equals(faqId)) {
            return fail("invalid_input", "The edit is not of this suggestion's FAQ.");
          }
        }
        const written = await updateFaq(tx, actor, faqId, expectedVersion, parsed, {
          reason,
          requestId,
        });
        await decide(tx, actor, outline, at, requestId, {
          state: "approved",
          faqVersionAfter: written.number,
        });
        return { faqId: String(faqId), version: written.version, number: written.number };
      });
    },

    async rejectSuggestion(user, suggestionIdInput, noteInput, options) {
      const suggestionId = parseSuggestionId(suggestionIdInput);
      const requestId = parseRequestId(options?.requestId);
      const note = decisionNote(noteInput);
      await transact(async (tx) => {
        const actor = await loadActor(tx, user);
        const at = new Date();
        const outline = await waitingSuggestion(tx, actor, suggestionId, at);
        // The note is kept with the words, and the expiry is left as it is: it leaves 90 days after
        // the suggestion was sent. Where the words are already gone the note has no reader, so the
        // decision stands without it; an expired suggestion is refused by the decision itself.
        await tx.faqSuggestionTexts.updateOne(
          { _id: suggestionId, expiresAt: { $gt: at } },
          { $set: { decisionNote: note } },
        );
        await decide(tx, actor, outline, at, requestId, { state: "rejected" });
      });
    },

    async confirmFaq(user, faqIdInput, expectedVersionInput, options) {
      const faqId = parseFaqId(faqIdInput);
      const expectedVersion = checkVersion(expectedVersionInput);
      const requestId = parseRequestId(options?.requestId);
      return transact(async (tx) => {
        const actor = await loadActor(tx, user);
        const faq = await faqAt(tx, faqId, expectedVersion);
        if (faq.status !== "needs_review") {
          return fail("invalid_input", "This FAQ does not need review.");
        }
        const review = faq.review as { policyVersionId: ObjectId } | undefined;
        const against = review
          ? await tx.policyVersions.findOne({ _id: review.policyVersionId })
          : null;
        const reason = against
          ? `Reviewed against version ${against.number} of the policy`
          : "Reviewed";
        const snapshot = contentOf(faq);
        const now = new Date();
        const written = await writeVersion(tx, faq as never, snapshot, {
          actor,
          reason,
          kind: "edit",
          at: now,
          reviewed: true,
        });
        await record(tx, actor, {
          action: "faq.confirm_review",
          faqId,
          before: { version: expectedVersion, number: faq.current.number, status: faq.status },
          after: { version: written.version, number: written.number, status: "active" },
          kind: "faq.reviewed",
          versionId: written.versionId,
          at: now,
          requestId,
        });
        return { version: written.version, number: written.number };
      });
    },

    async restoreFaq(user, faqIdInput, expectedVersionInput, numberInput, options) {
      const faqId = parseFaqId(faqIdInput);
      const expectedVersion = checkVersion(expectedVersionInput);
      if (!Number.isInteger(numberInput) || numberInput < 1) {
        fail("invalid_input", "The version to restore must be a positive integer.");
      }
      const reason = text(options?.reason, "reason", faqLimits.reason);
      const requestId = parseRequestId(options?.requestId);
      return transact(async (tx) => {
        const actor = await loadActor(tx, user);
        const faq = await faqAt(tx, faqId, expectedVersion);
        const chosen = await tx.faqVersions.findOne({ faqId, number: numberInput });
        if (!chosen) return fail("not_found", "This FAQ has no such version.");
        const snapshot = contentOf(chosen.snapshot as Record<string, unknown>);
        // What was valid then may not be now: a department, a policy section or the linked form
        // may be gone.
        await checkReferences(tx, {
          audiences: snapshot.audiences,
          linkedSections: snapshot.linkedSections.map((link) => ({
            policyId: link.policyId,
            sectionId: link.sectionId,
          })),
        });
        await checkLinkedForm(
          tx,
          snapshot.linkedForm,
          contentOf(faq).linkedForm,
          "The version to restore links a form that has since been retired; edit the FAQ instead.",
        );
        const now = new Date();
        const written = await writeVersion(tx, faq as never, snapshot, {
          actor,
          reason,
          kind: "restore",
          at: now,
        });
        await record(tx, actor, {
          action: "faq.restore",
          faqId,
          before: { version: expectedVersion, number: faq.current.number },
          after: { version: written.version, number: written.number, restoredFrom: numberInput },
          kind: "faq.restored",
          versionId: written.versionId,
          at: now,
          requestId,
        });
        return { version: written.version, number: written.number };
      });
    },

    async mergeFaq(user, faqIdInput, expectedVersionInput, intoIdInput, intoVersionInput, options) {
      const faqId = parseFaqId(faqIdInput);
      const expectedVersion = checkVersion(expectedVersionInput);
      const intoId = parseFaqId(intoIdInput);
      const intoVersion = checkVersion(intoVersionInput);
      if (faqId.equals(intoId)) fail("invalid_input", "An FAQ cannot be merged into itself.");
      const reason = text(options?.reason, "reason", maxChangeReason);
      const requestId = parseRequestId(options?.requestId);
      return transact(async (tx) => {
        const actor = await loadActor(tx, user);
        // faqAt refuses a merged FAQ on either side, so merge targets stay one step deep.
        const merged = await faqAt(tx, faqId, expectedVersion);
        const survivor = await faqAt(tx, intoId, intoVersion);
        const snapshot = mergedSnapshot(contentOf(survivor), contentOf(merged), {
          addedBy: merged.createdBy as string,
          addedAt: merged.createdAt as Date,
        });
        await checkReferences(tx, snapshot);
        // A link taken from the merged FAQ is kept only while its form is active: a retired one
        // would show nothing, and the merge isn't refused for it.
        if (snapshot.linkedForm !== null && contentOf(survivor).linkedForm === null) {
          const form = await tx.forms.findOne(
            { _id: snapshot.linkedForm, status: "active" },
            { projection: { _id: 1 } },
          );
          if (!form) snapshot.linkedForm = null;
        }
        // A merged FAQ that needs review passes the mark on, so its stale links never enter the
        // FAQ kept unflagged.
        const review = merged.review
          ? combinedReview(survivor.review as Review | undefined, merged.review as Review)
          : undefined;
        const now = new Date();
        const written = await writeVersion(tx, survivor as never, snapshot, {
          actor,
          reason: `Merged in FAQ ${String(faqId)}: ${reason}`,
          kind: "merge",
          at: now,
          ...(review ? { review } : {}),
        });

        // The merged FAQ keeps its content; its version records the merge in its own history.
        const mergedNumber = (merged.current as { number: number }).number + 1;
        const mergedVersionId = new ObjectId();
        await tx.faqVersions.insertOne({
          _id: mergedVersionId,
          faqId,
          number: mergedNumber,
          snapshot: contentOf(merged),
          changedBy: actor.authUserId,
          reason: `Merged into FAQ ${String(intoId)}: ${reason}`,
          kind: "merge",
          at: now,
        });
        const moved = await tx.faqs.updateOne(
          { _id: faqId, version: expectedVersion },
          {
            $set: {
              status: "merged",
              mergedInto: intoId,
              current: { versionId: mergedVersionId, number: mergedNumber },
              updatedAt: now,
            },
            $unset: { review: "" },
            $inc: { version: 1 },
          },
        );
        if (moved.matchedCount === 0) {
          fail("conflict", "The FAQ changed meanwhile; reload it and try again.");
        }

        const repointed = await repoint(tx, actor, faqId, intoId, now, requestId);
        await record(tx, actor, {
          action: "faq.merge",
          faqId: intoId,
          before: { version: intoVersion, number: survivor.current.number },
          after: {
            version: written.version,
            number: written.number,
            mergedIn: String(faqId),
            repointed: repointed.map(String),
            ...(review ? { status: "needs_review" } : {}),
          },
          kind: "faq.edited",
          versionId: written.versionId,
          at: now,
          requestId,
        });
        await record(tx, actor, {
          action: "faq.merge",
          faqId,
          before: {
            version: expectedVersion,
            number: merged.current.number,
            status: merged.status,
          },
          after: {
            version: expectedVersion + 1,
            number: mergedNumber,
            status: "merged",
            mergedInto: String(intoId),
          },
          kind: "faq.edited",
          versionId: mergedVersionId,
          at: now,
          requestId,
        });
        return {
          survivorId: String(intoId),
          version: written.version,
          number: written.number,
          repointed: repointed.map(String),
        };
      });
    },

    async splitFaq(user, faqIdInput, expectedVersionInput, input, options) {
      const faqId = parseFaqId(faqIdInput);
      const expectedVersion = checkVersion(expectedVersionInput);
      const parsed = parseFaqInput(input);
      if (parsed.phrasings.length === 0) {
        fail("invalid_input", "Choose at least one phrasing to move.");
      }
      const reason = text(options?.reason, "reason", maxChangeReason);
      const requestId = parseRequestId(options?.requestId);
      return transact(async (tx) => {
        const actor = await loadActor(tx, user);
        const source = await faqAt(tx, faqId, expectedVersion);
        const own = source.phrasings as Phrasing[];
        const chosen = new Set(parsed.phrasings.map(sameWords));
        const moving = own.filter((phrasing) => chosen.has(sameWords(phrasing.text)));
        if (moving.length !== chosen.size) {
          fail("invalid_input", "A phrasing to move is not one of this FAQ's phrasings.");
        }
        await checkReferences(tx, parsed);
        // The new FAQ suggests a form only if the split gives it one; the source keeps its own.
        await checkLinkedForm(tx, parsed.linkedForm ?? null, null);
        const now = new Date();

        const kept = { ...contentOf(source), phrasings: own.filter((p) => !moving.includes(p)) };
        const newId = new ObjectId();
        const sourceWritten = await writeVersion(tx, source as never, kept, {
          actor,
          reason: `Split into FAQ ${String(newId)}: ${reason}`,
          kind: "split",
          at: now,
        });

        const snapshot: Snapshot = {
          ...parsed,
          phrasings: moving,
          linkedForm: parsed.linkedForm ?? null,
        };
        const versionId = new ObjectId();
        await tx.faqVersions.insertOne({
          _id: versionId,
          faqId: newId,
          number: 1,
          snapshot,
          changedBy: actor.authUserId,
          reason: `Split from FAQ ${String(faqId)}: ${reason}`,
          kind: "split",
          at: now,
        });
        await tx.faqs.insertOne({
          _id: newId,
          ...snapshot,
          status: "active",
          current: { versionId, number: 1 },
          createdBy: actor.authUserId,
          createdAt: now,
          updatedAt: now,
          version: 1,
        });

        await record(tx, actor, {
          action: "faq.split",
          faqId,
          before: { version: expectedVersion, number: source.current.number },
          after: {
            version: sourceWritten.version,
            number: sourceWritten.number,
            splitInto: String(newId),
            moved: moving.length,
          },
          kind: "faq.edited",
          versionId: sourceWritten.versionId,
          at: now,
          requestId,
        });
        await record(tx, actor, {
          action: "faq.split",
          faqId: newId,
          before: null,
          after: { version: 1, number: 1, splitFrom: String(faqId), moved: moving.length },
          kind: "faq.created",
          versionId,
          at: now,
          requestId,
        });
        return {
          faqId: String(newId),
          version: 1,
          number: 1,
          sourceVersion: sourceWritten.version,
        };
      });
    },
  };
}

type Phrasing = { text: string; addedBy: string; addedAt: Date };
type Link = { policyId: ObjectId; sectionId: string };
type Snapshot = {
  question: string;
  answer: string;
  audiences: string[];
  phrasings: Phrasing[];
  linkedSections: Link[];
  linkedForm: ObjectId | null;
};
/** As given: linkedForm undefined means "keep the current link" (none for a new FAQ). */
type ParsedFaq = Omit<Snapshot, "phrasings" | "linkedForm"> & {
  phrasings: string[];
  linkedForm: ObjectId | null | undefined;
};

const contentKeys = [
  "question",
  "answer",
  "audiences",
  "phrasings",
  "linkedSections",
  "linkedForm",
] as const;
const objectIdText = /^[0-9a-f]{24}$/;

/** Room left in a version's reason for the FAQ it names, so the whole fits faqLimits.reason. */
const maxChangeReason = faqLimits.reason - 64;

type Review = { staleSections: Link[]; policyVersionId: ObjectId; flaggedAt: Date };

/**
 * Two review marks as one: every stale section of either, once, and the policy version and time of
 * the later flag.
 */
export function combinedReview(kept: Review | undefined, other: Review): Review {
  const key = (link: Link) => `${String(link.policyId)}:${link.sectionId}`;
  const staleSections = [
    ...new Map(
      [...(kept?.staleSections ?? []), ...other.staleSections].map((link) => [key(link), link]),
    ).values(),
  ].map((link) => ({ policyId: link.policyId, sectionId: link.sectionId }));
  const later = kept && kept.flaggedAt > other.flaggedAt ? kept : other;
  return { staleSections, policyVersionId: later.policyVersionId, flaggedAt: later.flaggedAt };
}

/**
 * An FAQ record's content fields, as a snapshot holds them. A record or snapshot written before
 * FAQs could link a form has no linkedForm, which is no link.
 */
const contentOf = (faq: Record<string, unknown>): Snapshot =>
  ({
    ...Object.fromEntries(contentKeys.map((key) => [key, faq[key]])),
    linkedForm: (faq.linkedForm as ObjectId | null | undefined) ?? null,
  }) as unknown as Snapshot;

/**
 * The survivor's content after a merge: the merged FAQ's question and phrasings added as
 * phrasings the survivor does not already say in the same words, keeping who added each and when,
 * and its links added where new. Over either limit is refused, never cut.
 */
function mergedSnapshot(
  survivor: Snapshot,
  merged: Snapshot,
  /** Who wrote the merged FAQ's question, and when, for it as a phrasing. */
  asked: { addedBy: string; addedAt: Date },
): Snapshot {
  const said = new Set(
    [survivor.question, ...survivor.phrasings.map((p) => p.text)].map(sameWords),
  );
  const phrasings = [...survivor.phrasings];
  const gained = [{ text: merged.question, ...asked }, ...merged.phrasings];
  for (const phrasing of gained) {
    const key = sameWords(phrasing.text);
    if (said.has(key)) continue;
    said.add(key);
    phrasings.push(phrasing);
  }
  if (phrasings.length > faqLimits.phrasings) {
    fail(
      "invalid_input",
      `Merged, the FAQ would have more than ${faqLimits.phrasings} phrasings; remove some first.`,
    );
  }
  const linkKey = (link: Link) => `${String(link.policyId)}:${link.sectionId}`;
  const links = new Map(survivor.linkedSections.map((link) => [linkKey(link), link]));
  for (const link of merged.linkedSections)
    if (!links.has(linkKey(link))) links.set(linkKey(link), link);
  if (links.size > faqLimits.linkedSections) {
    fail(
      "invalid_input",
      `Merged, the FAQ would link more than ${faqLimits.linkedSections} sections; remove some first.`,
    );
  }
  // The survivor keeps its own form link; one with none takes the merged FAQ's (mergeFaq drops it
  // when that form is no longer active).
  return {
    ...survivor,
    phrasings,
    linkedSections: [...links.values()],
    linkedForm: survivor.linkedForm ?? merged.linkedForm,
  };
}

/** Text compared without case or repeated spaces, to find two phrasings that say the same. */
const sameWords = (value: string) => value.toLowerCase().replace(/\s+/g, " ");

function parseFaqId(value: unknown): ObjectId {
  if (typeof value !== "string" || !objectIdText.test(value))
    return fail("not_found", "No such FAQ.");
  return new ObjectId(value);
}

/** The request id a policy change was given, or a fresh one for a caller that gave none. */
function optionalRequestId(value: unknown): string {
  return value === undefined ? randomUUID() : parseRequestId(value);
}

function parseRequestId(value: unknown): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 100) {
    return fail("invalid_input", "A request id is required.");
  }
  return value;
}

function list(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value)) return fail("invalid_input", `${field} must be a list.`);
  if (value.length > max) return fail("invalid_input", `${field} has more than ${max} entries.`);
  return value;
}

/** Checks an FAQ's content: its shape, limits, audiences and phrasings, but not references. */
export function parseFaqInput(input: FaqInput): ParsedFaq {
  const question = text(input?.question, "question", faqLimits.question);
  const answer = text(input?.answer, "answer", faqLimits.answer);

  const audiences = [
    ...new Set(
      list(input?.audiences, "audiences", faqLimits.audiences).map((audience) => {
        const known = (audienceKinds as readonly unknown[]).includes(audience);
        if (!known && !(typeof audience === "string" && objectIdText.test(audience))) {
          return fail("invalid_input", "An audience is not all, managers, hr or a department.");
        }
        return audience as string;
      }),
    ),
  ];
  if (audiences.length === 0) fail("invalid_input", "An FAQ needs at least one audience.");

  const seen = new Set([sameWords(question)]);
  const phrasings = list(input?.phrasings, "phrasings", faqLimits.phrasings).map((value) => {
    const phrasing = text(value, "A phrasing", faqLimits.phrasing);
    const key = sameWords(phrasing);
    if (seen.has(key)) {
      return fail("invalid_input", "A phrasing repeats the question or another phrasing.");
    }
    seen.add(key);
    return phrasing;
  });

  const linked = new Set<string>();
  const linkedSections = list(
    input?.linkedSections,
    "linkedSections",
    faqLimits.linkedSections,
  ).map((value) => {
    const { policyId, sectionId } = (value ?? {}) as Record<string, unknown>;
    if (
      typeof policyId !== "string" ||
      !objectIdText.test(policyId) ||
      typeof sectionId !== "string" ||
      !sectionIdPattern.test(sectionId)
    ) {
      return fail("invalid_input", "A linked section is not a policy section.");
    }
    const key = `${policyId}:${sectionId}`;
    if (linked.has(key)) return fail("invalid_input", "A section is linked twice.");
    linked.add(key);
    return { policyId: new ObjectId(policyId), sectionId };
  });

  const form = input?.linkedForm;
  if (
    form !== undefined &&
    form !== null &&
    !(typeof form === "string" && objectIdText.test(form))
  ) {
    fail("invalid_input", "The linked form is not a form.");
  }
  const linkedForm =
    typeof form === "string" ? new ObjectId(form) : form === null ? null : undefined;

  return { question, answer, audiences, phrasings, linkedSections, linkedForm };
}

/**
 * Refuses a linked form that is not an active form, when the change sets one. A link the FAQ
 * already holds is kept as it is even if its form has since been retired: the reads then hide it,
 * and an unrelated edit is not refused for it. Read in the change's transaction.
 */
async function checkLinkedForm(
  tx: ContentTx,
  linkedForm: ObjectId | null,
  current: ObjectId | null,
  message = "The linked form is not an active form.",
): Promise<void> {
  if (linkedForm === null || (current !== null && linkedForm.equals(current))) return;
  const form = await tx.forms.findOne(
    { _id: linkedForm, status: "active" },
    { projection: { _id: 1 } },
  );
  if (!form) fail("invalid_input", message);
}

/**
 * The snapshot for `parsed`: each phrasing that the current FAQ already has (in the same words)
 * keeps who added it and when; any other is added now by the actor.
 */
function withPhrasings(
  parsed: ParsedFaq,
  current: Phrasing[],
  actor: Actor,
  now: Date,
  /** The link the FAQ already has, kept when the input leaves linkedForm out. */
  currentLink: ObjectId | null = null,
): Snapshot {
  const existing = new Map(current.map((phrasing) => [sameWords(phrasing.text), phrasing]));
  return {
    ...parsed,
    linkedForm: parsed.linkedForm === undefined ? currentLink : parsed.linkedForm,
    phrasings: parsed.phrasings.map((phrasing) => {
      const kept = existing.get(sameWords(phrasing));
      return kept
        ? { text: phrasing, addedBy: kept.addedBy, addedAt: kept.addedAt }
        : { text: phrasing, addedBy: actor.authUserId, addedAt: now };
    }),
  };
}

/**
 * Refuses an audience naming a department that does not exist, and a linked section that is not
 * in its policy's current published version. Read in the change's transaction, which also writes
 * each linked policy's guard (see 0013-policy-link-guard).
 */
async function checkReferences(
  tx: ContentTx,
  { audiences, linkedSections }: Pick<Snapshot, "audiences" | "linkedSections">,
): Promise<void> {
  const departmentIds = audiences
    .filter((audience) => objectIdText.test(audience))
    .map((id) => new ObjectId(id));
  if (departmentIds.length > 0) {
    const found = await tx.departments.countDocuments({ _id: { $in: departmentIds } });
    if (found !== departmentIds.length) {
      fail("invalid_input", "An audience names a department that does not exist.");
    }
  }

  const byPolicy = new Map<string, Set<string>>();
  for (const link of linkedSections) {
    const key = String(link.policyId);
    byPolicy.set(key, (byPolicy.get(key) ?? new Set()).add(link.sectionId));
  }
  for (const [policyId, sectionIds] of byPolicy) {
    // Writing the linked policy's guard makes a publish of that policy running at the same time
    // conflict with this change, so one of them retries and the publish sees this FAQ's links.
    await tx.policies.updateOne({ _id: new ObjectId(policyId) }, { $inc: { linkGuard: 1 } });
    const policy = await tx.policies.findOne(
      { _id: new ObjectId(policyId) },
      { projection: { published: 1 } },
    );
    const published = policy?.published
      ? await tx.policyVersions.findOne(
          { _id: policy.published.versionId, policyId: policy._id },
          { projection: { "sections.sectionId": 1 } },
        )
      : null;
    const present = new Set(
      ((published?.sections ?? []) as { sectionId: string }[]).map((section) => section.sectionId),
    );
    for (const sectionId of sectionIds) {
      if (!present.has(sectionId)) {
        fail("invalid_input", "A linked section is not in its policy's published version.");
      }
    }
  }
}

let shared: ContentService | undefined;

/**
 * The service over the content admin user's connection, created once per process. The URL is
 * checked like every other MongoDB URL, so a remote host without verified TLS is refused here.
 */
export function contentService(
  env: Record<string, string | undefined> = process.env,
): ContentService {
  if (!shared) {
    if (!env.MONGODB_CONTENT_ADMIN_URL) throw new Error("MONGODB_CONTENT_ADMIN_URL must be set.");
    const { url, database } = readDataConfig({
      MONGODB_URL: env.MONGODB_CONTENT_ADMIN_URL,
      MONGODB_DATABASE: env.MONGODB_DATABASE,
    });
    shared = createContentService({ client: createMongoClient(url), database });
  }
  return shared;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
