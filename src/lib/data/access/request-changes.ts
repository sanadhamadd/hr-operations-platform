import "server-only";

import type { ProblemCode } from "@/lib/forms/validate";

import { assertCapabilities, DataUnavailable, type Capabilities } from "../internal/policy";
import {
  requestService,
  RequestServiceError,
  type Draft,
  type DraftListing,
} from "../internal/privileged/request-service";
import { actingUserFor } from "./acting-user";

/*
 * A member's own drafts, through the request service: reading them, and saving, discarding and
 * submitting one. Each call checks the viewer's capabilities and makes exactly one service call;
 * the service checks the member again in its transaction. Each is async, so a refused check
 * arrives as a rejection like any other. Drafts are never read from the application's own
 * connection.
 */

export type RequestChangeRefusalCode = RequestServiceError["code"] | "unavailable";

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

/** The viewer's own draft of a form they may use, or null. */
export async function myDraft(caps: Capabilities, formId: string): Promise<Draft | null> {
  const user = actorFor(caps);
  return change(() => requestService().myDraft(user, formId));
}

/** The viewer's live drafts, each saying whether its form is still theirs to use. */
export async function myDrafts(caps: Capabilities): Promise<DraftListing[]> {
  const user = actorFor(caps);
  return change(() => requestService().myDrafts(user));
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

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
