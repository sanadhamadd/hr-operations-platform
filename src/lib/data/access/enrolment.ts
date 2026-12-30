import "server-only";

import { createHash, timingSafeEqual } from "node:crypto";

import { ObjectId } from "mongodb";

import { assertVerifiedSession, type VerifiedSession } from "@/lib/auth/verified-session";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { countingGrant, newestUse } from "../internal/enrolment-uses";
import { readAccessData } from "../internal/policy";
import { peopleService } from "../internal/privileged/people-service";
import { readTimeLimitMs } from "./read-limits";

/*
 * The data side of setting up an authenticator with a one-time code. Every function acts for the
 * verified session's own account and takes no user id. The page's gate decides who may reach it;
 * these check the code, spend its grant and audit the result. Reads use the application login, the
 * use record and the event the people admin's. A failure to reach the data throws DataUnavailable.
 */

/** How long after its use record a factor may still be verified, in milliseconds. */
export const enrolmentUseWindowMs = 15 * 60 * 1000;

export type EnrolmentUse = {
  readonly grantId: string;
  readonly factorId: string;
  readonly usedAt: Date;
};

const codePattern = /^[0-9a-f]{32}$/;
const factorIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const grantIdPattern = /^[0-9a-f]{24}$/;
/** Compared against when there is no grant to compare with; no code hashes to it. */
const noHash = "0".repeat(64);

function accountOf(session: VerifiedSession): string {
  assertVerifiedSession(session);
  return session.authUserId;
}

/**
 * The grant the code opens for the session's own account, or null for every refusal alike: no
 * grant, a wrong code, expired, used, someone else's, older than a reset, or dated ahead.
 */
export async function checkEnrolmentCode(
  session: VerifiedSession,
  code: string,
): Promise<{ readonly grantId: string } | null> {
  const authUserId = accountOf(session);
  // One path for every refusal: the grant is always read and a hash always compared in constant
  // time, so neither the timing nor the outcome tells one refusal from another.
  const wellFormed = typeof code === "string" && codePattern.test(code);
  const grant = await readAccessData(async () =>
    countingGrant(await getDatabase(), authUserId, new Date(), readTimeLimitMs),
  );
  const stored = grant && /^[0-9a-f]{64}$/.test(grant.codeHash) ? grant.codeHash : noHash;
  const given = createHash("sha256")
    .update(wellFormed ? code : "", "utf8")
    .digest();
  const matches = timingSafeEqual(given, Buffer.from(stored, "hex"));
  return grant && wellFormed && stored !== noHash && matches
    ? Object.freeze({ grantId: String(grant._id) })
    : null;
}

/**
 * Spends the grant by inserting its use record, after checking again that it is still the
 * account's counting grant. "refused" when it is not, or when it already has a use.
 */
export async function recordEnrolmentUse(
  session: VerifiedSession,
  use: { readonly grantId: string; readonly factorId: string },
): Promise<"recorded" | "refused"> {
  const authUserId = accountOf(session);
  const { grantId, factorId } = use ?? {};
  if (typeof grantId !== "string" || !grantIdPattern.test(grantId)) return "refused";
  if (typeof factorId !== "string" || !factorIdPattern.test(factorId)) return "refused";
  return readAccessData(async () => {
    const grant = await countingGrant(await getDatabase(), authUserId, new Date(), readTimeLimitMs);
    if (!grant || String(grant._id) !== grantId) return "refused";
    // The check and the insert are not one transaction: the people admin's login, which inserts,
    // has nothing on the grants. A reset or a newer code landing between them only spends a grant
    // that no longer counts, and confirm-enrolment refuses that use: it isn't the newest grant's,
    // or it comes before the reset.
    const spent = await peopleService().spendEnrolmentGrant(
      authUserId,
      new ObjectId(grantId),
      factorId,
    );
    return spent ? "recorded" : "refused";
  });
}

/** The account's newest use record, if it is at most enrolmentUseWindowMs old; otherwise null. */
export async function currentEnrolmentUse(session: VerifiedSession): Promise<EnrolmentUse | null> {
  const authUserId = accountOf(session);
  const now = new Date();
  const use = await readAccessData(async () =>
    newestUse(await getDatabase(), authUserId, now, readTimeLimitMs),
  );
  if (!use || now.getTime() - use.usedAt.getTime() > enrolmentUseWindowMs) return null;
  return Object.freeze({
    grantId: String(use._id),
    factorId: use.factorId,
    usedAt: new Date(use.usedAt.getTime()),
  });
}

/**
 * Audits that the member verified the factor enrolled with the grant. Refused unless the current
 * use record names exactly this grant and factor.
 */
export async function recordFactorEnrolled(
  session: VerifiedSession,
  enrolled: { readonly grantId: string; readonly factorId: string },
): Promise<void> {
  const authUserId = accountOf(session);
  const current = await currentEnrolmentUse(session);
  if (!current || current.grantId !== enrolled?.grantId || current.factorId !== enrolled.factorId) {
    throw new Error("No current enrolment names this authenticator.");
  }
  await readAccessData(async () => {
    const grant = await (
      await getDatabase()
    )
      .collection<{ _id: ObjectId; reason?: unknown }>(collections.enrolmentGrants)
      .findOne(
        { _id: new ObjectId(current.grantId) },
        { projection: { reason: 1 }, maxTimeMS: readTimeLimitMs },
      );
    // Grants are only ever inserted, so the grant a use names is always there.
    if (typeof grant?.reason !== "string") throw new Error("The used grant could not be read.");
    await peopleService().recordFactorEnrolled(authUserId, {
      grantId: current.grantId,
      factorId: current.factorId,
      reason: grant.reason,
    });
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
