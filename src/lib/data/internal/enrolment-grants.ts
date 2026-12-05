import { createHash, randomBytes } from "node:crypto";

import { ObjectId } from "mongodb";

import { auditActor, cliActor } from "./privileged/rules";
import type { ProvisionerTx } from "./privileged/transaction";
import {
  enrolmentGrantWindowMs,
  type enrolmentGrantReasons,
} from "./migrations/0009-enrolment-grants";

/*
 * Enrolment grants: a one-time code that lets an HR member enrol an authenticator. Only the
 * provisioner issues them. The code is returned to the command, printed once, and never stored,
 * logged or audited; the database keeps only its sha-256. A newer grant replaces the older one,
 * since only the newest counts. Replacing is at worst a denial of service, because it voids the
 * older code and never widens what anyone can do.
 */

export type EnrolmentGrantReason = (typeof enrolmentGrantReasons)[number];

/** A fresh 128-bit code, as 32 lowercase hex characters. */
export function newEnrolmentCode(): string {
  return randomBytes(16).toString("hex");
}

/** The hex sha-256 of a code, the only form of it the database holds. */
export function hashEnrolmentCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

/**
 * Issues a grant for `userId` inside the provisioner's transaction and audits it. The event names
 * the grant and, when an unexpired grant existed, the one it replaces; it never holds the code or
 * its hash. Two issuers racing may each miss the other's replacement in their event; the grants
 * themselves stay correct, as only the newest counts.
 */
export async function issueEnrolmentGrant(
  tx: ProvisionerTx,
  userId: string,
  reason: EnrolmentGrantReason,
  issuedBy: string | "none",
  requestId: string,
): Promise<{ code: string; grantId: string }> {
  const code = newEnrolmentCode();
  const createdAt = new Date();
  const allowedUntil = new Date(createdAt.getTime() + enrolmentGrantWindowMs);
  const previous = await tx.enrolmentGrants.findOne(
    { authUserId: userId },
    { sort: { createdAt: -1, _id: -1 }, projection: { _id: 1, allowedUntil: 1 } },
  );
  const replaces =
    previous && previous.allowedUntil instanceof Date && previous.allowedUntil > createdAt
      ? String(previous._id)
      : undefined;
  const _id = new ObjectId();
  await tx.enrolmentGrants.insertOne({
    _id,
    authUserId: userId,
    codeHash: hashEnrolmentCode(code),
    reason,
    issuedBy,
    createdAt,
    allowedUntil,
  });
  await tx.auditEvents.insertOne({
    at: createdAt,
    actor: auditActor(cliActor),
    action: "membership.enrolment_grant",
    target: { type: "membership", id: userId },
    before: null,
    after: {
      grantId: String(_id),
      reason,
      issuedBy,
      allowedUntil,
      ...(replaces ? { replaces } : {}),
    },
    requestId,
  });
  return { code, grantId: String(_id) };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
