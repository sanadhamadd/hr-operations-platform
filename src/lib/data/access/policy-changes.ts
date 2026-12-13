import "server-only";

import { assertFreshProof, sensitiveChangeFreshSeconds, type FreshProof } from "@/lib/auth/session";

import { assertCapabilities, DataUnavailable, type Capabilities } from "../internal/policy";
import {
  contentService,
  ContentServiceError,
  type SectionInput,
} from "../internal/privileged/content-service";
import { actingUserFor } from "./acting-user";

/*
 * The changes HR makes to policies, one function per kind. Each checks the viewer's capabilities
 * and that the viewer is an HR member (any HR member may change content), then, for publishing,
 * the fresh proof, and makes exactly one content-service call. The service checks the actor
 * again in its transaction.
 */

/** How recent the code behind publishing must be, in seconds. */
export const freshPolicyChanges = Object.freeze({ publishPolicy: sensitiveChangeFreshSeconds });

export type PolicyChangeRefusalCode = ContentServiceError["code"] | "unavailable";

/** A change the service or the data layer refused; the action maps the code to its message. */
export class PolicyChangeRefused extends Error {
  constructor(
    readonly code: PolicyChangeRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "PolicyChangeRefused";
  }
}

async function change<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ContentServiceError) {
      throw new PolicyChangeRefused(error.code, error.message);
    }
    if (error instanceof DataUnavailable) {
      throw new PolicyChangeRefused("unavailable", "The records could not be reached.");
    }
    throw error;
  }
}

function actorFor(caps: Capabilities) {
  assertCapabilities(caps);
  if (!caps.isHr) {
    throw new PolicyChangeRefused("not_authorized", "Only HR members may change policies.");
  }
  return actingUserFor(caps);
}

/** The action's request id, which the change's audit event carries; a direct caller may omit it. */
type ChangeOptions = { requestId?: string };

export function createPolicy(
  caps: Capabilities,
  input: { slug: string; title: string },
  options: ChangeOptions = {},
) {
  const user = actorFor(caps);
  return change(() =>
    contentService().createPolicy(user, { slug: input.slug, title: input.title }, options),
  );
}

export function savePolicyDraft(
  caps: Capabilities,
  policyId: string,
  version: number,
  draft: { title: string; sections: readonly SectionInput[] },
  options: ChangeOptions = {},
) {
  const user = actorFor(caps);
  return change(() =>
    contentService().saveDraft(
      user,
      policyId,
      version,
      { title: draft.title, sections: draft.sections },
      options,
    ),
  );
}

export function publishPolicy(
  proof: FreshProof,
  caps: Capabilities,
  policyId: string,
  version: number,
  changeNote: string,
  options: ChangeOptions = {},
) {
  assertCapabilities(caps);
  assertFreshProof(proof, caps, freshPolicyChanges.publishPolicy);
  const user = actorFor(caps);
  return change(() => contentService().publish(user, policyId, version, changeNote, options));
}

export function discardPolicyDraft(
  caps: Capabilities,
  policyId: string,
  version: number,
  options: ChangeOptions = {},
) {
  const user = actorFor(caps);
  return change(() => contentService().discardDraft(user, policyId, version, options));
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
