import "server-only";

import { assertFreshProof, sensitiveChangeFreshSeconds, type FreshProof } from "@/lib/auth/session";

import { assertCapabilities, DataUnavailable, type Capabilities } from "../internal/policy";
import {
  contentService,
  ContentServiceError,
  GroupAlreadyResolved,
  type FaqInput,
  type GroupAnswer,
} from "../internal/privileged/content-service";
import { actingUserFor } from "./acting-user";

/*
 * The changes HR makes to FAQs, one function per kind. An FAQ has no draft: a change reaches the
 * members it is for at once, so every change is treated as publishing and needs a recent code.
 * Each checks the viewer's capabilities, the fresh proof and that the viewer is an HR member, then
 * makes exactly one content-service call, which records the action's request id in its audit
 * event. The service checks the actor again in its transaction.
 */

/** How recent the code behind each change must be, in seconds. */
export const freshFaqChanges = Object.freeze({
  createFaq: sensitiveChangeFreshSeconds,
  editFaq: sensitiveChangeFreshSeconds,
  restoreFaq: sensitiveChangeFreshSeconds,
  confirmFaq: sensitiveChangeFreshSeconds,
  mergeFaq: sensitiveChangeFreshSeconds,
  splitFaq: sensitiveChangeFreshSeconds,
});

/** How recent the code behind answering a question group with an FAQ must be, in seconds. */
export const freshGroupAnswer = sensitiveChangeFreshSeconds;

export type FaqChangeRefusalCode = ContentServiceError["code"] | "group_resolved" | "unavailable";

/** A change the service or the data layer refused; the action maps the code to its message. */
export class FaqChangeRefused extends Error {
  constructor(
    readonly code: FaqChangeRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "FaqChangeRefused";
  }
}

async function change<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof GroupAlreadyResolved) {
      throw new FaqChangeRefused("group_resolved", error.message);
    }
    if (error instanceof ContentServiceError) {
      throw new FaqChangeRefused(error.code, error.message);
    }
    if (error instanceof DataUnavailable) {
      throw new FaqChangeRefused("unavailable", "The records could not be reached.");
    }
    throw error;
  }
}

/**
 * The FAQ's own fields, and nothing else the caller added. linkedForm is passed only when given:
 * left out, an edit keeps the FAQ's link, which the content service tells apart from null.
 */
const contentOf = (input: FaqInput): FaqInput => ({
  question: input.question,
  answer: input.answer,
  audiences: input.audiences,
  phrasings: input.phrasings,
  linkedSections: input.linkedSections,
  ...(input.linkedForm === undefined ? {} : { linkedForm: input.linkedForm }),
});

function actorFor(proof: FreshProof, caps: Capabilities, window: number) {
  assertCapabilities(caps);
  assertFreshProof(proof, caps, window);
  if (!caps.isHr) {
    throw new FaqChangeRefused("not_authorized", "Only HR members may change FAQs.");
  }
  return actingUserFor(caps);
}

export function createFaq(
  proof: FreshProof,
  caps: Capabilities,
  input: FaqInput,
  options: { requestId: string },
) {
  const user = actorFor(proof, caps, freshFaqChanges.createFaq);
  return change(() =>
    contentService().createFaq(user, contentOf(input), { requestId: options.requestId }),
  );
}

export function editFaq(
  proof: FreshProof,
  caps: Capabilities,
  faqId: string,
  version: number,
  input: FaqInput,
  options: { reason: string; requestId: string },
) {
  const user = actorFor(proof, caps, freshFaqChanges.editFaq);
  return change(() =>
    contentService().editFaq(user, faqId, version, contentOf(input), {
      reason: options.reason,
      requestId: options.requestId,
    }),
  );
}

/** Confirms that an FAQ a policy publish marked needs_review is still right. */
export function confirmFaq(
  proof: FreshProof,
  caps: Capabilities,
  faqId: string,
  version: number,
  options: { requestId: string },
) {
  const user = actorFor(proof, caps, freshFaqChanges.confirmFaq);
  return change(() =>
    contentService().confirmFaq(user, faqId, version, { requestId: options.requestId }),
  );
}

export function restoreFaq(
  proof: FreshProof,
  caps: Capabilities,
  faqId: string,
  version: number,
  number: number,
  options: { reason: string; requestId: string },
) {
  const user = actorFor(proof, caps, freshFaqChanges.restoreFaq);
  return change(() =>
    contentService().restoreFaq(user, faqId, version, number, {
      reason: options.reason,
      requestId: options.requestId,
    }),
  );
}

/**
 * Merges one FAQ into another, which survives; members who open the merged FAQ are taken to the
 * survivor. Neither may be merged already.
 */
export function mergeFaq(
  proof: FreshProof,
  caps: Capabilities,
  faqId: string,
  version: number,
  intoId: string,
  intoVersion: number,
  options: { reason: string; requestId: string },
) {
  const user = actorFor(proof, caps, freshFaqChanges.mergeFaq);
  return change(() =>
    contentService().mergeFaq(user, faqId, version, intoId, intoVersion, {
      reason: options.reason,
      requestId: options.requestId,
    }),
  );
}

/**
 * Answers an open question group with a new FAQ, or a new version of an existing one at the
 * version the editor opened, in one step: the group is resolved and the askers who can open the
 * FAQ are told. Refused with "group_resolved" when another HR member resolved it first, and
 * "conflict" when the FAQ changed since it was opened; nothing is written either way.
 */
export function answerGroup(
  proof: FreshProof,
  caps: Capabilities,
  groupId: string,
  answer: GroupAnswer,
  options: { requestId: string },
): Promise<GroupAnswered> {
  const user = actorFor(proof, caps, freshGroupAnswer);
  const faq = contentOf(answer.faq);
  return change(() =>
    contentService().answerGroup(
      user,
      groupId,
      "faqId" in answer
        ? { faqId: answer.faqId, version: answer.version, faq, reason: answer.reason }
        : { faq },
      { requestId: options.requestId },
    ),
  ).then((done) => ({
    faqId: done.faqId,
    version: done.version,
    number: done.number,
    reach: reachOf(done.told, done.notTold),
  }));
}

/**
 * Who was told, as HR may see it. The group's size is shown elsewhere, so a count of one to four
 * on either side would give the other away: then only whether anyone wasn't told is said.
 */
export type GroupReach = { told: number; notTold: number } | { someNotTold: boolean };

export type GroupAnswered = { faqId: string; version: number; number: number; reach: GroupReach };

const smallCount = (count: number) => count >= 1 && count <= 4;

function reachOf(told: number, notTold: number): GroupReach {
  return smallCount(told) || smallCount(notTold) ? { someNotTold: notTold > 0 } : { told, notTold };
}

/** Moves some of an FAQ's phrasings to a new FAQ with its own question and answer. */
export function splitFaq(
  proof: FreshProof,
  caps: Capabilities,
  faqId: string,
  version: number,
  input: FaqInput,
  options: { reason: string; requestId: string },
) {
  const user = actorFor(proof, caps, freshFaqChanges.splitFaq);
  return change(() =>
    contentService().splitFaq(user, faqId, version, contentOf(input), {
      reason: options.reason,
      requestId: options.requestId,
    }),
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
