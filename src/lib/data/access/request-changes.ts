import "server-only";

import { assertFreshProof, sensitiveChangeFreshSeconds, type FreshProof } from "@/lib/auth/session";
import type { ProblemCode } from "@/lib/forms/validate";

import {
  assertCapabilities,
  DataUnavailable,
  readAccessData,
  type Capabilities,
} from "../internal/policy";
import {
  requestService,
  RequestServiceError,
  type CloseBinding,
  type DecisionBinding,
  type DecisionOptions,
  type Draft,
  type DraftListing,
  type ReasonOptions,
  type SkipBinding,
  type WithdrawBinding,
} from "../internal/privileged/request-service";
import { actingUserFor } from "./acting-user";
import { recordDecisionRead } from "./approvals";

/*
 * A member's own drafts, through the request service: reading them, and saving, discarding and
 * submitting one. Each call checks the viewer's capabilities and makes exactly one service call;
 * the service checks the member again in its transaction. Each is async, so a refused check
 * arrives as a rejection like any other. Drafts are never read from the application's own
 * connection.
 */

export type RequestChangeRefusalCode =
  | RequestServiceError["code"]
  | "unavailable"
  /** A decision reads the answers, and the access log couldn't record that: nothing was written. */
  | "answers_hidden";

/** A change the service or the data layer refused; the action maps the code to its words. */
export class RequestChangeRefused extends Error {
  constructor(
    readonly code: RequestChangeRefusalCode,
    message: string,
    /** For invalid_input: the problem with each field, by key. Never the values given. */
    readonly problems?: Readonly<Record<string, ProblemCode>>,
  ) {
    super(message);
    this.name = "RequestChangeRefused";
  }
}

async function change<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof RequestServiceError) {
      throw new RequestChangeRefused(error.code, error.message, error.problems);
    }
    if (error instanceof DataUnavailable) {
      throw new RequestChangeRefused("unavailable", "The records could not be reached.");
    }
    throw error;
  }
}

function actorFor(caps: Capabilities) {
  assertCapabilities(caps);
  return actingUserFor(caps);
}

/**
 * A member's own draft read, which a page needs before it may open a form. The service's answers
 * come back as refusals, as from change(), except "busy": for a read it means the database couldn't
 * be reached within the transaction's time limit. That, and any other failure (a closed client, a
 * lost connection), is DataUnavailable, as readAccessData makes it for every other read, so the
 * page shows it as unavailable. Only the reads: an outage during a write leaves its result unknown,
 * so the writes keep change() alone, where "busy" keeps its own meaning.
 */
async function draftRead<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof RequestServiceError && error.code !== "busy") {
      throw new RequestChangeRefused(error.code, error.message, error.problems);
    }
    return readAccessData(() => Promise.reject(error));
  }
}

/** The viewer's own draft of a form they may use, or null. */
export async function myDraft(caps: Capabilities, formId: string): Promise<Draft | null> {
  const user = actorFor(caps);
  return draftRead(() => requestService().myDraft(user, formId));
}

/** The viewer's live drafts, each saying whether its form is still theirs to use. */
export async function myDrafts(caps: Capabilities): Promise<DraftListing[]> {
  const user = actorFor(caps);
  return draftRead(() => requestService().myDrafts(user));
}

export async function saveDraft(
  caps: Capabilities,
  input: { formId: string; formVersionId: string; values: unknown; version: number | null },
) {
  const user = actorFor(caps);
  return change(() => requestService().saveDraft(user, input));
}

export async function discardDraft(caps: Capabilities, formId: string, version: number) {
  const user = actorFor(caps);
  return change(() => requestService().discardDraft(user, formId, version));
}

export async function submitDraft(
  caps: Capabilities,
  input: { formId: string; submitKey: string; version: number },
  options: { requestId: string },
) {
  const user = actorFor(caps);
  return change(() => requestService().submit(user, input, options));
}

/*
 * Decisions on someone else's request. A manager decides with their session alone: managers have
 * no second factor. An HR member decides with a recent code, as for other sensitive changes, at
 * either step: the HR step, or the manager step of someone they manage. The service decides who
 * may act, in its transaction. A note given with a decision is shown to the requester, so the page
 * says so beside the field.
 */

/** How recent the code behind an HR member's request change must be, in seconds. */
export const requestFreshChanges = Object.freeze({
  decideManagerStep: sensitiveChangeFreshSeconds,
  decideHrStep: sensitiveChangeFreshSeconds,
  skipManagerStep: sensitiveChangeFreshSeconds,
  closeRequest: sensitiveChangeFreshSeconds,
});

/**
 * Refuses a decision whose reading of the answers can't be recorded, with answers_hidden and
 * nothing written, as the decision page withholds them. The reading is recorded only when the
 * decider may read the request; otherwise nothing is recorded or said here, and the service
 * refuses the decision as before.
 */
async function refuseUnrecorded(caps: Capabilities, binding: DecisionBinding, httpId: string) {
  const { opening } = await change(() =>
    recordDecisionRead(caps, binding.requestId, { requestId: httpId }),
  );
  if (opening === "hidden") {
    throw new RequestChangeRefused(
      "answers_hidden",
      "The decision was not made: reading the answers could not be recorded.",
    );
  }
}

/**
 * A manager approves or rejects the manager step of a request from someone they manage now. A
 * manager who is an HR member needs a recent code for it, as for their HR step; anyone else passes
 * null, and has no second factor to give.
 */
export async function decideManagerStep(
  proof: FreshProof | null,
  caps: Capabilities,
  binding: DecisionBinding,
  options: DecisionOptions,
) {
  const user = actorFor(caps);
  if (caps.isHr) assertFreshProof(proof as FreshProof, caps, requestFreshChanges.decideManagerStep);
  // Set here alone, after the check above: the service asks for a code when the role it reads is
  // HR and this is false, so a member made HR since the session was read is not let through.
  const checked = { ...options, freshCodeChecked: caps.isHr };
  await refuseUnrecorded(caps, binding, options.requestId);
  return change(() => requestService().decideManagerStep(user, binding, checked));
}

/** An HR member approves or rejects the HR step, with a recent code. */
export async function decideHrStep(
  proof: FreshProof,
  caps: Capabilities,
  binding: DecisionBinding,
  options: DecisionOptions,
) {
  const user = actorFor(caps);
  assertFreshProof(proof, caps, requestFreshChanges.decideHrStep);
  if (!caps.isHr) {
    throw new RequestChangeRefused("not_authorized", "Only HR members decide the HR step.");
  }
  await refuseUnrecorded(caps, binding, options.requestId);
  return change(() => requestService().decideHrStep(user, binding, options));
}

/*
 * Endings. The requester withdraws their own pending request with their session alone, as they
 * submitted it. HR skips a manager step that has no active manager, or closes a request, with a
 * recent code and a reason the requester reads, so the page says so beside the field.
 */

/** The requester withdraws their own pending request, bound to the version their page showed. */
export async function withdrawRequest(
  caps: Capabilities,
  binding: WithdrawBinding,
  options: { requestId: string },
) {
  const user = actorFor(caps);
  return change(() => requestService().withdraw(user, binding, options));
}

/** An HR member moves on a manager step that has no active manager, with a recent code. */
export async function skipManagerStep(
  proof: FreshProof,
  caps: Capabilities,
  binding: SkipBinding,
  options: ReasonOptions,
) {
  const user = actorFor(caps);
  assertFreshProof(proof, caps, requestFreshChanges.skipManagerStep);
  if (!caps.isHr) {
    throw new RequestChangeRefused("not_authorized", "Only HR members skip a manager step.");
  }
  return change(() => requestService().skipManagerStep(user, binding, options));
}

/** An HR member closes a pending request that isn't their own, with a recent code. */
export async function closeRequest(
  proof: FreshProof,
  caps: Capabilities,
  binding: CloseBinding,
  options: ReasonOptions,
) {
  const user = actorFor(caps);
  assertFreshProof(proof, caps, requestFreshChanges.closeRequest);
  if (!caps.isHr) {
    throw new RequestChangeRefused("not_authorized", "Only HR members close a request.");
  }
  return change(() => requestService().closeRequest(user, binding, options));
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
