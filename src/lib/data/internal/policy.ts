import "server-only";

import type { ObjectId } from "mongodb";

import { assertVerifiedSession, type VerifiedSession } from "@/lib/auth/verified-session";

import { getDatabase } from "./client";
import { collections, passwordExpiryUseId } from "./collections";
import { newestGrant, newestUse } from "./enrolment-uses";
import { isHrRole } from "./roles";

/*
 * What a signed-in user may do, worked out on the server from their own records. The session
 * passes only the verified session it built from what the Auth server returned; the role, status, permissions and place in
 * the organisation are read fresh from MongoDB on every request, so nothing a request sends can
 * grant a capability. Access modules take Capabilities and scope every query by them.
 */

export type Role = "employee" | "manager" | "hr";

declare const capabilitiesBrand: unique symbol;

/** Made only by resolveCapabilities in this module; the brand is not exported. */
export type Capabilities = {
  readonly authUserId: string;
  readonly personId: string;
  readonly role: Role;
  readonly permissions: readonly string[];
  readonly isHr: boolean;
  readonly managesPeople: boolean;
  readonly departmentId: string;
  readonly locationId: string;
  /** The ids of the people who report directly to this user, read once per Capabilities. */
  directReportIds(): Promise<readonly string[]>;
  readonly [capabilitiesBrand]: true;
};

/**
 * An HR member's two-factor standing:
 * - "ok": aal2, at least one verified factor, and every verified factor a trusted TOTP factor;
 * - "challenge": the same factors, but the session is only aal1;
 * - "enrol": no verified factor yet;
 * - "reset-needed": a verified factor of another type or not trusted, or a token issued no later
 *   than five seconds after the last authenticator reset.
 */
export type SecondFactorState = "ok" | "challenge" | "enrol" | "reset-needed";

/**
 * What resolveCapabilities returns for an active, current HR member whose second factor is not
 * "ok": who it is and what the member must do next, and nothing that grants access. It is never
 * registered, so assertCapabilities, actingUserFor and every access function refuse it.
 */
export type PendingSecondFactor = {
  readonly authUserId: string;
  readonly state: Exclude<SecondFactorState, "ok">;
  readonly registryEntry: RegistryEntry;
  /** Present only after a reset that expired the password; see passwordExpiryOf. */
  readonly passwordExpiry?: PasswordExpiry;
  /**
   * The member set up an authenticator with a one-time code and is waiting for an operator to
   * confirm it: see awaitingOperator. It words the message only and never grants access.
   */
  readonly awaitingConfirmation: boolean;
};

/**
 * A password expiry recorded by an authenticator reset: the deadline for choosing a new password
 * from a reset link without a second factor. It is used once: the people service records the use,
 * and an expiry with a use record is spent.
 */
export type PasswordExpiry = { readonly expiresAt: Date };

/**
 * The entry's password expiry, for an account that is enrolling again after a reset and holds no
 * verified factor; null otherwise, or when the stored value is not a date. Whether it was already
 * used is read separately.
 */
export function passwordExpiryOf(
  state: SecondFactorState,
  trust: FactorTrust | null,
): PasswordExpiry | null {
  if (state !== "enrol" || !(trust?.resetAt instanceof Date)) return null;
  const expiresAt = trust.passwordExpiresAt;
  if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime())) return null;
  return Object.freeze({ expiresAt: new Date(expiresAt.getTime()) });
}

/**
 * What the trust registry holds for an account, as the session sees it: "trusted" when one of the
 * session's verified factors is trusted, "reset" when a reset is recorded and none is, "none"
 * when there is no reset and the account was made as an HR member by the provisioner (it holds a
 * provision grant), and "reset" otherwise. Later routing tells an account that never enrolled
 * from one after a reset by it: only "none" may set a first password at aal1. An HR account made
 * before grants existed has no provision grant, so it reads "reset" and enrols first. Bootstrap
 * and reset grants change nothing here, and grants the application can write are never read.
 */
export type RegistryEntry = "none" | "trusted" | "reset";

export function registryEntryOf(
  session: Pick<VerifiedSession, "verifiedFactors">,
  trust: FactorTrust | null,
  provisioned: boolean,
): RegistryEntry {
  const trusted = new Set(trust?.trustedFactorIds ?? []);
  if (session.verifiedFactors.some((factor) => trusted.has(factor.id))) return "trusted";
  if (trust?.resetAt instanceof Date) return "reset";
  return provisioned ? "none" : "reset";
}

/** The trust registry's record for one account: the factors the app trusts, and the last reset. */
export type FactorTrust = {
  trustedFactorIds?: readonly unknown[];
  resetAt?: Date;
  passwordExpiresAt?: unknown;
};

/**
 * How many seconds after an authenticator reset a token must be issued to count. resetAt comes
 * from the database clock and iat from the Auth server's; the margin absorbs a small skew, and a
 * token issued exactly at the margin is refused too.
 */
export const resetMarginSeconds = 5;

/**
 * The two-factor standing of a session against the trust registry. A trusted factor is a verified
 * factor whose id is in trustedFactorIds; an id in the registry with no verified factor counts for
 * nothing.
 */
export function secondFactorState(
  session: Pick<VerifiedSession, "aal" | "verifiedFactors" | "issuedAt">,
  trust: FactorTrust | null,
): SecondFactorState {
  const resetAt = trust?.resetAt;
  if (resetAt instanceof Date && !Number.isNaN(resetAt.getTime())) {
    const earliest = Math.floor(resetAt.getTime() / 1000) + resetMarginSeconds;
    if (!(session.issuedAt > earliest)) return "reset-needed";
  }
  if (session.verifiedFactors.length === 0) return "enrol";
  const trusted = new Set(
    (trust?.trustedFactorIds ?? []).filter((id): id is string => typeof id === "string"),
  );
  const allTrustedTotp = session.verifiedFactors.every(
    (factor) => factor.type === "totp" && trusted.has(factor.id),
  );
  if (!allTrustedTotp) return "reset-needed";
  return session.aal === "aal2" ? "ok" : "challenge";
}

export type DenialReason = "invalid-identity" | "no-membership" | "disabled" | "no-person" | "left";

/** The user may not use the platform. Pages and routes turn this into a refusal, never a retry. */
export class AccessDenied extends Error {
  constructor(readonly reason: DenialReason) {
    super(`Access denied: ${reason}.`);
    this.name = "AccessDenied";
  }
}

/** The records could not be read. Callers refuse the request; they never fall back to allowing. */
export class DataUnavailable extends Error {
  constructor() {
    super("The access records could not be read.");
    this.name = "DataUnavailable";
  }
}

/** Every Capabilities object this module has resolved; anything else is refused at runtime. */
// One registry per process, not per module copy: Next.js can bundle this module separately into
// route handlers and server components, and capabilities resolved by one copy must pass the
// other's check. The WeakSet holds nothing alive.
//
// This guards against accidental misuse, not hostile code running in the same process: such code
// could still add to the registry through WeakSet.prototype.add. What it prevents is a
// replacement or a look-alike registry: the global property is defined once, non-writable and
// non-configurable, only a real WeakSet is accepted, and the WeakSet methods are captured at load,
// so an own `has` or `add` on the registry, or a later change to WeakSet.prototype, is never used.
const weakSetHas = WeakSet.prototype.has;
const weakSetAdd = WeakSet.prototype.add;
const registryKey = Symbol.for("hr-operations-platform.capabilities");

/**
 * Throws unless an existing registry property is locked and holds a real WeakSet. Exported for its
 * tests only; it never returns the registry.
 */
export function assertRegistryDescriptor(descriptor: PropertyDescriptor): void {
  if (descriptor.writable || descriptor.configurable || "get" in descriptor) {
    throw new Error("The capabilities registry is not locked; refusing to start.");
  }
  try {
    // The captured method checks the WeakSet brand and throws on anything else.
    weakSetHas.call(descriptor.value, {});
  } catch {
    throw new Error("The capabilities registry is not a WeakSet; refusing to start.");
  }
}

function openRegistry(): WeakSet<object> {
  const existing = Object.getOwnPropertyDescriptor(globalThis, registryKey);
  if (existing) {
    assertRegistryDescriptor(existing);
    return existing.value as WeakSet<object>;
  }
  const created = new WeakSet<object>();
  Object.defineProperty(globalThis, registryKey, {
    value: created,
    writable: false,
    configurable: false,
    enumerable: false,
  });
  return created;
}

const issued = openRegistry();

/**
 * Whether `value` is capabilities this module resolved: a look-alike, a pending second factor or
 * anything else is not. Uses the method captured at load, as assertCapabilities does.
 */
export function isCapabilities(value: unknown): value is Capabilities {
  return typeof value === "object" && value !== null && weakSetHas.call(issued, value);
}

/** Throws unless `caps` came from resolveCapabilities, whatever its static type claims. */
export function assertCapabilities(caps: Capabilities): void {
  if (typeof caps !== "object" || caps === null || !weakSetHas.call(issued, caps)) {
    throw new TypeError("Resolved capabilities are required.");
  }
}

const accountIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const roles: readonly string[] = ["employee", "manager", "hr"];

type MembershipRecord = {
  _id: string;
  personId: ObjectId;
  role: string;
  status: string;
};

type PersonRecord = {
  _id: ObjectId;
  departmentId: unknown;
  locationId: unknown;
  employmentStatus: string;
  anonymisedAt?: unknown;
};

/**
 * Runs a read of the access records, including getting the database itself (a missing or refused
 * configuration), and reports any failure as DataUnavailable, so callers refuse rather than allow.
 */
export async function readAccessData<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    // The error's name alone, never its message or data, so a bug isn't silent as an outage.
    console.warn(JSON.stringify({ event: "data-unavailable", error: (error as Error)?.name }));
    throw new DataUnavailable();
  }
}

const read = readAccessData;

/** How long one access-record read may take; with the 2 s server selection, an outage refuses fast. */
const readTimeLimitMs = 2_000;

/**
 * Resolves the capabilities of the account the Auth server verified. `session` must come from
 * src/lib/auth/session.ts, which alone builds it; any other object is refused.
 */
export async function resolveCapabilities(
  session: VerifiedSession,
): Promise<Capabilities | PendingSecondFactor> {
  assertVerifiedSession(session);
  const { authUserId } = session;
  if (typeof authUserId !== "string" || !accountIdPattern.test(authUserId)) {
    throw new AccessDenied("invalid-identity");
  }

  const db = await read(async () => getDatabase());
  const membership = await read(() =>
    db
      .collection<MembershipRecord>(collections.memberships)
      .findOne({ _id: authUserId }, { maxTimeMS: readTimeLimitMs }),
  );
  if (!membership || !roles.includes(membership.role)) throw new AccessDenied("no-membership");
  if (membership.status !== "active") throw new AccessDenied("disabled");

  const person = await read(() =>
    db
      .collection<PersonRecord>(collections.people)
      .findOne({ _id: membership.personId }, { maxTimeMS: readTimeLimitMs }),
  );
  if (!person) throw new AccessDenied("no-person");
  if (person.employmentStatus === "terminated" || person.anonymisedAt) {
    throw new AccessDenied("left");
  }

  const role = membership.role as Role;
  // Grants live in their own collection, written only by the command-line provisioner. An empty
  // or absent list is no grant, and a grant counts only while the role is hr.
  const grant = await read(() =>
    db
      .collection<{ _id: string; grants?: unknown }>(collections.permissions)
      .findOne({ _id: authUserId }, { maxTimeMS: readTimeLimitMs }),
  );
  const permissions = Array.isArray(grant?.grants)
    ? grant.grants.filter((value): value is string => typeof value === "string")
    : [];
  // An HR member gets capabilities only with a second factor in order; everyone else needs none.
  // The registry is read after the membership and person checks, so a disabled or departed HR
  // member is refused as such, whatever their factors.
  if (isHrRole(role)) {
    const trust = await read(() =>
      db
        .collection<{ _id: string } & FactorTrust>(collections.factorTrust)
        .findOne({ _id: authUserId }, { maxTimeMS: readTimeLimitMs }),
    );
    const state = secondFactorState(session, trust);
    if (state !== "ok") {
      let passwordExpiry = passwordExpiryOf(state, trust);
      // An expiry whose use is recorded is spent, so a reset link cannot use it a second time.
      if (passwordExpiry) {
        const useId = passwordExpiryUseId(authUserId, passwordExpiry.expiresAt);
        const used = await read(() =>
          db
            .collection<{ _id: string }>(collections.passwordExpiryUses)
            .findOne({ _id: useId }, { projection: { _id: 1 }, maxTimeMS: readTimeLimitMs }),
        );
        if (used) passwordExpiry = null;
      }
      // Only a grant the provisioner issued when it made the account counts; the code's hash is
      // never read here.
      const provisioned =
        registryEntryOf(session, trust, true) === "none" &&
        (await read(() =>
          db
            .collection<{ _id: unknown }>(collections.enrolmentGrants)
            .findOne(
              { authUserId, reason: "provision" },
              { projection: { _id: 1 }, maxTimeMS: readTimeLimitMs },
            ),
        )) !== null;
      const awaitingConfirmation =
        state === "reset-needed" &&
        (await read(async () => awaitingOperator(db, session, trust, authUserId)));
      return Object.freeze({
        authUserId,
        state,
        registryEntry: registryEntryOf(session, trust, provisioned),
        ...(passwordExpiry ? { passwordExpiry } : {}),
        awaitingConfirmation,
      });
    }
  }
  let reports: Promise<readonly string[]> | undefined;

  const caps = Object.freeze({
    authUserId,
    personId: String(person._id),
    role,
    permissions: Object.freeze(isHrRole(role) ? permissions : []),
    isHr: isHrRole(role),
    managesPeople: isHrRole(role) && permissions.includes("people.manage"),
    departmentId: String(person.departmentId),
    locationId: String(person.locationId),
    directReportIds() {
      reports ??= read(async () => {
        const rows = await db
          .collection(collections.people)
          .find(
            { managerId: person._id, employmentStatus: { $ne: "terminated" } },
            { projection: { _id: 1 }, maxTimeMS: readTimeLimitMs },
          )
          .toArray();
        return Object.freeze(rows.map((row) => String(row._id)));
      });
      return reports;
    },
  } as Omit<Capabilities, typeof capabilitiesBrand>) as Capabilities;
  weakSetAdd.call(issued, caps);
  return caps;
}

/**
 * Whether the account's only verified factor is an untrusted TOTP factor that its newest enrolment
 * use names, used after any reset: set up with a one-time code, and not yet confirmed. Anything
 * else needing a reset (another type, a second factor, one set up some other way) is false.
 */
async function awaitingOperator(
  db: Awaited<ReturnType<typeof getDatabase>>,
  session: VerifiedSession,
  trust: FactorTrust | null,
  authUserId: string,
): Promise<boolean> {
  const [factor, ...others] = session.verifiedFactors;
  if (!factor || others.length > 0 || factor.type !== "totp") return false;
  if ((trust?.trustedFactorIds ?? []).includes(factor.id)) return false;
  const now = new Date();
  const [use, grant] = await Promise.all([
    newestUse(db, authUserId, now, readTimeLimitMs),
    newestGrant(db, authUserId, now, readTimeLimitMs),
  ]);
  // As confirm-enrolment requires: a newer code issued since the setup voids it.
  if (!use || use.factorId !== factor.id || !grant || !grant._id.equals(use._id)) return false;
  const resetAt = trust?.resetAt;
  return !(resetAt instanceof Date) || use.usedAt > resetAt;
}

/** Who later FAQ answers and notices may address this user as: their department and location. */
export function audienceOf(caps: Capabilities): { departmentId: string; locationId: string } {
  assertCapabilities(caps);
  return { departmentId: caps.departmentId, locationId: caps.locationId };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
