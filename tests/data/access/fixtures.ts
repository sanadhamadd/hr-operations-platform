import { randomBytes } from "node:crypto";

import { inject } from "vitest";

import { createVerifiedSessionForTests, type VerifiedSession } from "@/lib/auth/verified-session";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { isCapabilities, resolveCapabilities, type Capabilities } from "@/lib/data/internal/policy";
import { userNames } from "@/lib/data/internal/setup";

import {
  createTestDatabase,
  insertMembership,
  trustFactorsFor,
  type TestDatabase,
} from "../support";

/**
 * A test database whose application user the code under test reaches through its own
 * configuration: MONGODB_URL and MONGODB_DATABASE point at the hr-app user of this database, so
 * getDatabase() runs exactly as in the application, as the least-privileged user. The access log's
 * connection string points at its insert-only user, so the dedicated reads record as they do in
 * the application.
 */
export async function useAppDatabase(fileUrl: string): Promise<{ db: TestDatabase; root: Db }> {
  const db = await createTestDatabase(fileUrl);
  const root = await db.as("root");
  const password = randomBytes(18).toString("base64url");
  await root.command({ updateUser: userNames.app, pwd: password });

  const server = new URL(inject("mongoRootUrl"));
  process.env.MONGODB_URL = `mongodb://${userNames.app}:${password}@${server.host}/?directConnection=true&authSource=${db.name}`;
  process.env.MONGODB_DATABASE = db.name;
  const accessLogPassword = randomBytes(18).toString("base64url");
  await root.command({ updateUser: userNames.accessLog, pwd: accessLogPassword });
  process.env.MONGODB_ACCESS_LOG_URL = `mongodb://${userNames.accessLog}:${accessLogPassword}@${server.host}/?directConnection=true&authSource=${db.name}`;
  return { db, root };
}

let sequence = 0;
const next = () => (++sequence).toString().padStart(4, "0");
export const accountId = () => `00000000-0000-4000-8000-${next().padStart(12, "0")}`;

/**
 * The TOTP factor id the fixtures give an account: a fixed prefix and the account id's last group,
 * so it is a valid UUID, one per account, and never equal to an account id.
 */
export const factorIdFor = (authUserId: string) =>
  `f0000000-0000-4000-8000-${authUserId.slice(-12)}`;

/**
 * A verified session for an account, as session.ts would build after the Auth server verified it:
 * by default at aal2 with the account's one TOTP factor, which addMember trusts for HR members.
 * Tests of the second-factor rule pass the claims they need instead.
 */
export const sessionFor = (
  authUserId: string,
  fields: Partial<Parameters<typeof createVerifiedSessionForTests>[0]> = {},
): VerifiedSession =>
  createVerifiedSessionForTests({
    authUserId,
    aal: "aal2",
    verifiedFactors: [{ id: factorIdFor(authUserId), type: "totp" }],
    amr: [{ method: "password" }, { method: "totp" }],
    ...fields,
  });

/**
 * Resolves an account's capabilities, failing the test with the state if the policy module gives a
 * pending second factor instead, for call sites that need Capabilities.
 */
export async function capsFor(session: VerifiedSession): Promise<Capabilities> {
  const resolved = await resolveCapabilities(session);
  if (!isCapabilities(resolved)) {
    throw new Error(`Expected capabilities, got a pending second factor: ${resolved.state}.`);
  }
  return resolved;
}
const tracked = () => ({ createdAt: new Date(), updatedAt: new Date(), version: 1 });

/** Builds ObjectIds with the driver's own class, which tests may not import directly. */
export async function idFactory(root: Db): Promise<() => unknown> {
  const { insertedId } = await root.collection("idSource").insertOne({});
  const ObjectIdClass = insertedId.constructor as new () => unknown;
  return () => new ObjectIdClass();
}

export type Org = { departmentId: unknown; locationId: unknown; newId: () => unknown };

export async function addOrg(root: Db): Promise<Org> {
  const newId = await idFactory(root);
  const departmentId = newId();
  const locationId = newId();
  await root.collection(collections.departments).insertMany([
    { _id: departmentId, code: "PAY", name: "Payroll", parentId: null, ...tracked() },
    { _id: newId(), code: "ENG", name: "Engineering", parentId: null, ...tracked() },
  ] as Document[]);
  await root.collection(collections.locations).insertMany([
    { _id: locationId, code: "DUB", name: "Dublin", timeZone: "Europe/Dublin", ...tracked() },
    { _id: newId(), code: "MAD", name: "Madrid", timeZone: "Europe/Madrid", ...tracked() },
  ] as Document[]);
  return { departmentId, locationId, newId };
}

export async function addPerson(root: Db, org: Org, change: Document = {}): Promise<Document> {
  const n = next();
  const person = {
    _id: org.newId(),
    employeeNumber: `E-${n}`,
    name: { given: "Avery", family: `Quinn ${n}` },
    workEmail: `person.${n}@example.com`,
    departmentId: org.departmentId,
    locationId: org.locationId,
    jobTitle: "Payroll specialist",
    startDate: new Date("2026-01-05"),
    employmentStatus: "active",
    managerId: null,
    ...tracked(),
    ...change,
  };
  await root.collection<Document>(collections.people).insertOne(person as Document);
  return person;
}

/**
 * A person with an account: their person record and a membership keyed by a new account id. An HR
 * member's factor (factorIdFor) is trusted through the provisioner, so sessionFor's default
 * session is in order; `trusted: false` leaves the registry empty.
 */
export async function addMember(
  root: Db,
  org: Org,
  membership: Document = {},
  person: Document = {},
  { trusted = true }: { trusted?: boolean } = {},
): Promise<{ authUserId: string; person: Document }> {
  const record = await addPerson(root, org, person);
  const authUserId = accountId();
  await insertMembership(root, {
    _id: authUserId,
    personId: record._id,
    role: "employee",
    status: "active",
    ...tracked(),
    ...membership,
  });
  if (trusted && membership.role === "hr") {
    await trustFactorsFor(root, authUserId, [factorIdFor(authUserId)]);
  }
  return { authUserId, person: record };
}

/** An enrolment grant for the account, as the provisioner writes one; its code is not kept. */
export async function addEnrolmentGrant(
  root: Db,
  authUserId: string,
  reason: "provision" | "bootstrap" | "reset",
): Promise<void> {
  const createdAt = new Date();
  await root.collection<Document>(collections.enrolmentGrants).insertOne({
    authUserId,
    codeHash: "0".repeat(64),
    reason,
    issuedBy: "none",
    createdAt,
    allowedUntil: new Date(createdAt.getTime() + 4 * 3_600_000),
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
