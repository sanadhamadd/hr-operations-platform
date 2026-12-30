import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";

import {
  checkEnrolmentCode,
  currentEnrolmentUse,
  enrolmentUseWindowMs,
  recordEnrolmentUse,
  recordFactorEnrolled,
} from "@/lib/data/access/enrolment";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { hashEnrolmentCode, newEnrolmentCode } from "@/lib/data/internal/enrolment-grants";
import { resolveCapabilities } from "@/lib/data/internal/policy";
import { userNames } from "@/lib/data/internal/setup";

import { accountId, addMember, addOrg, sessionFor, useAppDatabase } from "./access/fixtures";
import { trustFactorsFor, validationFailed, type TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * Setting up an authenticator with a one-time code, on the data side: which grant a code opens, how
 * a grant is spent once, the use record's rules and privileges, the audit event, and when a pending
 * HR member reads as waiting for an operator.
 */

const hour = 3_600_000;
let db: TestDatabase;
let root: Db;
let org: Awaited<ReturnType<typeof addOrg>>;
/** The driver's ObjectId class, which tests may not import directly. */
let ObjectId: new (hex?: string) => never;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const password = randomBytes(18).toString("base64url");
  await root.command({ updateUser: userNames.peopleAdmin, pwd: password });
  const server = new URL(inject("mongoRootUrl"));
  process.env.MONGODB_PEOPLE_ADMIN_URL = `mongodb://${userNames.peopleAdmin}:${password}@${server.host}/?directConnection=true&authSource=${db.name}`;
  org = await addOrg(root);
  ObjectId = (org.newId() as object).constructor as typeof ObjectId;
}, 120_000);

afterAll(async () => {
  await db?.drop();
});

/** An HR member with no trusted factor, and a session with no verified factor yet. */
async function enrolling() {
  const { authUserId } = await addMember(root, org, { role: "hr" }, {}, { trusted: false });
  return { authUserId, session: sessionFor(authUserId, { aal: "aal1", verifiedFactors: [] }) };
}

/** A grant for the account with a known code; `at` and validation can be moved for the edge cases. */
async function grant(authUserId: string, at = new Date(), validate = true) {
  const code = newEnrolmentCode();
  const _id = new ObjectId();
  await root.collection<Document>(collections.enrolmentGrants).insertOne(
    {
      _id,
      authUserId,
      codeHash: hashEnrolmentCode(code),
      reason: "provision",
      issuedBy: "none",
      createdAt: at,
      allowedUntil: new Date(at.getTime() + 4 * hour),
    },
    { bypassDocumentValidation: !validate },
  );
  return { code, grantId: String(_id) };
}

/** The code with its last character changed, so it is never the code itself. */
const mistyped = (code: string) => `${code.slice(0, 31)}${code.endsWith("0") ? "1" : "0"}`;
const factor = () => `f1000000-0000-4000-8000-${accountId().slice(-12)}`;
const uses = () => root.collection<Document>(collections.enrolmentGrantUses);

describe("a one-time code", () => {
  it("opens only the account's newest grant, with its own code", async () => {
    const { authUserId, session } = await enrolling();
    const older = await grant(authUserId, new Date(Date.now() - 1_000));
    const newer = await grant(authUserId);
    const other = await enrolling();
    expect(await checkEnrolmentCode(session, newer.code)).toEqual({ grantId: newer.grantId });
    // Replaced, mistyped, malformed, or someone else's: all the same null.
    for (const code of [older.code, mistyped(newer.code), newer.code.toUpperCase(), ""]) {
      expect(await checkEnrolmentCode(session, code)).toBeNull();
    }
    expect(await checkEnrolmentCode(other.session, newer.code)).toBeNull();
  });

  it.each([
    ["expired", -5 * hour, false],
    ["dated ahead", 60_000, false],
  ])("refuses a grant %s", async (_case, offset, validate) => {
    const { authUserId, session } = await enrolling();
    const { code } = await grant(authUserId, new Date(Date.now() + offset), validate);
    expect(await checkEnrolmentCode(session, code)).toBeNull();
  });

  it("refuses a grant issued before the last reset, and one already used", async () => {
    const reset = await enrolling();
    const { code } = await grant(reset.authUserId, new Date(Date.now() - 1_000));
    await trustFactorsFor(root, reset.authUserId, [], { resetAt: new Date() });
    expect(await checkEnrolmentCode(reset.session, code)).toBeNull();

    const used = await enrolling();
    const spent = await grant(used.authUserId);
    expect(await recordEnrolmentUse(used.session, { ...spent, factorId: factor() })).toBe(
      "recorded",
    );
    expect(await checkEnrolmentCode(used.session, spent.code)).toBeNull();
  });
});

describe("the edges of the newest grant", () => {
  it("refuses a grant created at the very instant of the last reset", async () => {
    const { authUserId, session } = await enrolling();
    const at = new Date(Date.now() - 1_000);
    const { code } = await grant(authUserId, at);
    await trustFactorsFor(root, authUserId, [], { resetAt: at });
    expect(await checkEnrolmentCode(session, code)).toBeNull();
  });

  it("breaks a tie in creation time by the higher id", async () => {
    const { authUserId, session } = await enrolling();
    const at = new Date(Date.now() - 1_000);
    const lower = await grant(authUserId, at);
    const higher = await grant(authUserId, at);
    expect(higher.grantId > lower.grantId).toBe(true);
    expect(await checkEnrolmentCode(session, higher.code)).toEqual({ grantId: higher.grantId });
    expect(await checkEnrolmentCode(session, lower.code)).toBeNull();
  });

  it("still counts an older valid grant behind one dated ahead", async () => {
    const { authUserId, session } = await enrolling();
    const older = await grant(authUserId, new Date(Date.now() - 1_000));
    const ahead = await grant(authUserId, new Date(Date.now() + 60_000), false);
    expect(await checkEnrolmentCode(session, older.code)).toEqual({ grantId: older.grantId });
    expect(await checkEnrolmentCode(session, ahead.code)).toBeNull();
  });
});

describe("an older grant", () => {
  it("stays refused once the newest is used", async () => {
    const { authUserId, session } = await enrolling();
    const older = await grant(authUserId, new Date(Date.now() - 2_000));
    const newer = await grant(authUserId, new Date(Date.now() - 1_000));
    expect(await recordEnrolmentUse(session, { ...newer, factorId: factor() })).toBe("recorded");
    expect(await checkEnrolmentCode(session, older.code)).toBeNull();
    expect(await recordEnrolmentUse(session, { ...older, factorId: factor() })).toBe("refused");
  });

  it("stays refused once the newest has expired", async () => {
    const { authUserId, session } = await enrolling();
    const older = await grant(authUserId, new Date(Date.now() - 2_000));
    // A newest grant whose window has passed while the older one's has not.
    const newer = await grant(authUserId, new Date(Date.now() - 1_000), false);
    await root
      .collection(collections.enrolmentGrants)
      .updateOne(
        { _id: new ObjectId(newer.grantId) },
        { $set: { allowedUntil: new Date(Date.now() - 1) } },
        { bypassDocumentValidation: true },
      );
    expect(await checkEnrolmentCode(session, newer.code)).toBeNull();
    expect(await checkEnrolmentCode(session, older.code)).toBeNull();
  });
});

describe("spending a grant", () => {
  it("records one use, naming the factor, and refuses another", async () => {
    const { authUserId, session } = await enrolling();
    const { grantId } = await grant(authUserId);
    const factorId = factor();
    expect(await recordEnrolmentUse(session, { grantId, factorId })).toBe("recorded");
    expect(await uses().findOne({ _id: new ObjectId(grantId) })).toEqual({
      _id: new ObjectId(grantId),
      authUserId,
      factorId,
      usedAt: expect.any(Date),
    });
    expect(await recordEnrolmentUse(session, { grantId, factorId: factor() })).toBe("refused");
  });

  it("gives two starts at once one use between them", async () => {
    const { authUserId, session } = await enrolling();
    const { grantId } = await grant(authUserId);
    const results = await Promise.all([
      recordEnrolmentUse(session, { grantId, factorId: factor() }),
      recordEnrolmentUse(session, { grantId, factorId: factor() }),
    ]);
    expect(results.sort()).toEqual(["recorded", "refused"]);
    expect(await uses().countDocuments({ authUserId })).toBe(1);
  });

  it("refuses a grant that isn't the account's counting one, or malformed ids", async () => {
    const { authUserId, session } = await enrolling();
    const older = await grant(authUserId, new Date(Date.now() - 1_000));
    const newer = await grant(authUserId);
    const other = await enrolling();
    expect(await recordEnrolmentUse(session, { ...older, factorId: factor() })).toBe("refused");
    expect(await recordEnrolmentUse(other.session, { ...newer, factorId: factor() })).toBe(
      "refused",
    );
    expect(await recordEnrolmentUse(session, { ...newer, factorId: "not-a-factor" })).toBe(
      "refused",
    );
    expect(
      await uses().countDocuments({ authUserId: { $in: [authUserId, other.authUserId] } }),
    ).toBe(0);
  });

  it("stores only valid uses, dated no earlier than a few seconds back", async () => {
    const use = (change: Document) => ({
      _id: new ObjectId(),
      authUserId: accountId(),
      factorId: factor(),
      usedAt: new Date(),
      ...change,
    });
    await expect(
      uses().insertOne(use({ usedAt: new Date(Date.now() - hour) })),
    ).rejects.toMatchObject(validationFailed);
    await expect(uses().insertOne(use({ code: "x" }))).rejects.toMatchObject(validationFailed);
    await expect(uses().insertOne(use({ factorId: "x" }))).rejects.toMatchObject(validationFailed);
  });
});

describe("the current use and the enrolled event", () => {
  it("names the newest use for 15 minutes, and audits its factor only", async () => {
    const { authUserId, session } = await enrolling();
    const { grantId } = await grant(authUserId);
    const factorId = factor();
    await recordEnrolmentUse(session, { grantId, factorId });
    expect(await currentEnrolmentUse(session)).toMatchObject({ grantId, factorId });

    await expect(recordFactorEnrolled(session, { grantId, factorId: factor() })).rejects.toThrow();
    await recordFactorEnrolled(session, { grantId, factorId });
    const event = await root
      .collection<Document>(collections.auditEvents)
      .findOne({ action: "factor.enrolled", "target.id": authUserId });
    expect(event).toMatchObject({
      actor: { kind: "person", authUserId, role: "hr" },
      target: { type: "membership", id: authUserId },
      before: null,
      after: { factorId, grantId, reason: "provision" },
    });

    await uses().updateOne(
      { _id: new ObjectId(grantId) },
      { $set: { usedAt: new Date(Date.now() - enrolmentUseWindowMs - 1_000) } },
      { bypassDocumentValidation: true },
    );
    expect(await currentEnrolmentUse(session)).toBeNull();
  });

  it("sets aside a use at or before the account's last reset", async () => {
    const { authUserId, session } = await enrolling();
    const { grantId } = await grant(authUserId);
    const factorId = factor();
    await recordEnrolmentUse(session, { grantId, factorId });
    const use = await uses().findOne({ _id: new ObjectId(grantId) });
    // Exactly on the limit: a reset at the very time of the use still ends it.
    await trustFactorsFor(root, authUserId, [], { resetAt: use?.usedAt as Date });
    expect(await currentEnrolmentUse(session)).toBeNull();
    await expect(recordFactorEnrolled(session, { grantId, factorId })).rejects.toThrow();
  });
});

describe("waiting for an operator", () => {
  /**
   * A member whose one verified TOTP factor is untrusted, and the use record at `usedAt` that
   * spent their newest grant.
   */
  async function enrolled(usedAt: Date, named = true) {
    const { authUserId } = await enrolling();
    const factorId = factor();
    const { grantId } = await grant(authUserId, new Date(usedAt.getTime() - 1_000), false);
    await uses().insertOne(
      { _id: new ObjectId(grantId), authUserId, factorId: named ? factorId : factor(), usedAt },
      { bypassDocumentValidation: true },
    );
    const session = (extra: { id: string; type: string }[] = []) =>
      sessionFor(authUserId, { verifiedFactors: [{ id: factorId, type: "totp" }, ...extra] });
    return { authUserId, session };
  }

  it("is true for the sole untrusted factor its newest use names", async () => {
    const { session } = await enrolled(new Date());
    expect(await resolveCapabilities(session())).toMatchObject({
      state: "reset-needed",
      awaitingConfirmation: true,
    });
  });

  it("is false for another factor, a second factor, a replaced code, or a use before the last reset", async () => {
    const other = await enrolled(new Date(), false);
    expect(await resolveCapabilities(other.session())).toMatchObject({
      awaitingConfirmation: false,
    });
    const two = await enrolled(new Date());
    expect(await resolveCapabilities(two.session([{ id: factor(), type: "totp" }]))).toMatchObject({
      awaitingConfirmation: false,
    });
    // A newer code issued since the setup voids it, as confirm-enrolment holds.
    const replaced = await enrolled(new Date(Date.now() - 1_000));
    await grant(replaced.authUserId);
    expect(await resolveCapabilities(replaced.session())).toMatchObject({
      state: "reset-needed",
      awaitingConfirmation: false,
    });
    const before = await enrolled(new Date(Date.now() - 2 * hour));
    await trustFactorsFor(root, before.authUserId, [], { resetAt: new Date(Date.now() - hour) });
    expect(await resolveCapabilities(before.session())).toMatchObject({
      state: "reset-needed",
      awaitingConfirmation: false,
    });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
