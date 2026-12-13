import { randomBytes, randomUUID } from "node:crypto";

import { ObjectId, type MongoClient } from "mongodb";

import { readDataConfig } from "../config";
import { createMongoClient, errorCodes, isServerError } from "../connection";
import { policyLimits, sectionIdPattern, slugPattern } from "../migrations/0010-policies";
import type { ActingUser } from "./people-service";
import {
  auditActor,
  currentPeople,
  fail,
  PeopleServiceError,
  userIdPattern,
  type Actor,
} from "./rules";
import { inContentTransaction, TransactionTimeLimit, type ContentTx } from "./transaction";

export { PeopleServiceError as ContentServiceError };

/*
 * The privileged writer of policies, and the only module that reads MONGODB_CONTENT_ADMIN_URL.
 * Any active HR member may write (the owner: HR admins control the content); the action that
 * calls publish also asks for a fresh second factor. Each operation is one transaction that
 * re-checks the acting user, guards the policy by its version, and writes its audit event and its
 * outbox record with the change, so a change is never recorded without happening or the reverse.
 *
 * Published text is a snapshot in policyVersions, which this service may only insert into.
 */

/** The content admin database user, as setup.ts creates it; a data test keeps the two equal. */
export const contentAdminUser = "hr-content-admin";

export type SectionInput = { sectionId?: string; heading: string; body: string };
export type Section = { sectionId: string; heading: string; body: string };

export type ContentService = {
  /** A new policy with an empty draft. The slug is its address and never changes. */
  createPolicy(
    user: ActingUser,
    input: { slug: string; title: string },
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
  ): Promise<{ version: number; sectionIds: string[] }>;
  /** Publishes the draft as the next version; the previous one stays in the history. */
  publish(
    user: ActingUser,
    policyId: string,
    expectedVersion: number,
    changeNote: string,
  ): Promise<{ version: number; number: number; versionId: string }>;
  /** Drops the draft; the published version, if any, is unchanged. */
  discardDraft(
    user: ActingUser,
    policyId: string,
    expectedVersion: number,
  ): Promise<{ version: number }>;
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
          slug ? "Another policy already has this slug." : "The policy changed meanwhile.",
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

  async function record(
    tx: ContentTx,
    actor: Actor,
    event: {
      action: string;
      policyId: ObjectId;
      before: Record<string, unknown> | null;
      after: Record<string, unknown>;
      kind: "policy.created" | "policy.draft_saved" | "policy.published" | "policy.draft_discarded";
      versionId?: ObjectId;
      at: Date;
    },
  ): Promise<void> {
    await tx.auditEvents.insertOne({
      at: event.at,
      actor: auditActor(actor),
      action: event.action,
      target: { type: "policy", id: event.policyId },
      before: event.before,
      after: event.after,
      requestId: randomUUID(),
    });
    await tx.contentEvents.insertOne({
      kind: event.kind,
      sourceId: event.policyId,
      ...(event.versionId ? { versionId: event.versionId } : {}),
      at: event.at,
    });
  }

  return {
    async createPolicy(user, input) {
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
          at: now,
        });
        return { policyId: String(policyId), version: 1 };
      });
    },

    async saveDraft(user, policyIdInput, expectedVersionInput, input) {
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
          at: now,
        });
        return { version, sectionIds: sections.map((section) => section.sectionId) };
      });
    },

    async publish(user, policyIdInput, expectedVersionInput, changeNoteInput) {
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
        await record(tx, actor, {
          action: "policy.publish",
          policyId,
          before: {
            version: expectedVersion,
            ...(previous ? { number: previous.number, versionId: previous.versionId } : {}),
          },
          after: { version, number, versionId },
          kind: "policy.published",
          versionId,
          at: now,
        });
        return { version, number, versionId: String(versionId) };
      });
    },

    async discardDraft(user, policyIdInput, expectedVersionInput) {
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
          at: now,
        });
        return { version };
      });
    },
  };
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
