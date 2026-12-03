import { describe, expect, it } from "vitest";

import type { Assurance, Viewer } from "./access";
import { evilTargets } from "./redirect.test-cases";
import type { SecondFactorStatus } from "./session";
import {
  challengeGate,
  freshChallengePath,
  freshProof,
  passwordChangeGate,
  passwordFreshSeconds,
} from "./two-factor";

const userId = "00000000-0000-4000-8000-000000000001";
const trusted = "f0000000-0000-4000-8000-000000000001";
const second = "f0000000-0000-4000-8000-000000000002";

const assurance = (change: Partial<Assurance> = {}): Assurance => ({
  aal: "aal1",
  freshTotpAt: null,
  recovery: false,
  totpFactorIds: [trusted],
  ...change,
});

/** An HR member signed in with a password whose second factor is in `state`. */
const pendingHr = (state: string, change: Partial<Assurance> = {}): Viewer => ({
  userId,
  email: "jordan.lee@example.com",
  membership: null,
  refusal: "second-factor",
  reason: state,
  assurance: assurance(change),
});

const member = (role: "employee" | "hr", change: Partial<Assurance> = {}): Viewer => ({
  userId,
  email: "jordan.lee@example.com",
  membership: { role, status: "active" },
  refusal: null,
  capabilities: {},
  assurance: assurance(change),
});

describe("the challenge gate", () => {
  it("challenges an HR member waiting on the factor, with the factor chosen here", () => {
    expect(challengeGate(pendingHr("challenge"), { returnTo: "/admin/people" })).toEqual({
      kind: "challenge",
      factorId: trusted,
      accountId: userId,
      returnTo: "/admin/people",
    });
  });

  it("uses one of two trusted factors by its own choice", () => {
    const gate = challengeGate(pendingHr("challenge", { totpFactorIds: [trusted, second] }));
    expect(gate).toMatchObject({ kind: "challenge", factorId: trusted });
  });

  it.each(["enrol", "reset-needed"])("sends %s to /access-denied without a challenge", (state) => {
    expect(challengeGate(pendingHr(state))).toEqual({ kind: "redirect", to: "/access-denied" });
  });

  it.each([
    ["no session", null, "/login"],
    [
      "an outage",
      { userId, email: "", membership: null, refusal: "unavailable" } as Viewer,
      "/unavailable",
    ],
    [
      "a disabled account",
      {
        userId,
        email: "",
        membership: null,
        refusal: "disabled",
        assurance: assurance(),
      } as Viewer,
      "/access-denied",
    ],
    [
      "no membership",
      { userId, email: "", membership: null, refusal: "no-membership" } as Viewer,
      "/access-denied",
    ],
  ])("refuses %s before any verify", (_case, viewer, to) => {
    expect(challengeGate(viewer)).toEqual({ kind: "redirect", to });
  });

  it.each(evilTargets)("returns home instead of to %j", (returnTo) => {
    expect(challengeGate(pendingHr("challenge"), { returnTo })).toMatchObject({
      kind: "challenge",
      returnTo: "/admin/inbox",
    });
  });

  describe("the password form as a return target", () => {
    it("is allowed for an HR recovery session waiting on its challenge", () => {
      const gate = challengeGate(pendingHr("challenge", { recovery: true }), {
        returnTo: "/auth/set-password",
      });
      expect(gate).toMatchObject({ kind: "challenge", returnTo: "/auth/set-password" });
    });

    it("is refused without the recovery method in the verified session", () => {
      const gate = challengeGate(pendingHr("challenge"), { returnTo: "/auth/set-password" });
      expect(gate).toMatchObject({ returnTo: "/admin/inbox" });
    });

    it("is refused for a member who is not waiting on the HR challenge", () => {
      const gate = challengeGate(member("employee", { recovery: true }), {
        returnTo: "/auth/set-password",
      });
      expect(gate).toMatchObject({ kind: "challenge", returnTo: "/chat" });
    });

    it.each([
      ["an employee with an authenticator", member("employee")],
      ["an HR member at aal2", member("hr", { aal: "aal2" })],
      ["an HR member waiting on the challenge", pendingHr("challenge")],
    ])("is allowed for %s sent for a fresh code", (_case, viewer) => {
      const gate = challengeGate(viewer, { returnTo: "/auth/set-password", fresh: true });
      expect(gate).toMatchObject({ kind: "challenge", returnTo: "/auth/set-password" });
    });
  });

  it("challenges an employee with a TOTP factor at aal1, and not at aal2", () => {
    expect(challengeGate(member("employee"))).toMatchObject({ kind: "challenge" });
    expect(challengeGate(member("employee", { aal: "aal2" }), { returnTo: "/forms" })).toEqual({
      kind: "redirect",
      to: "/forms",
    });
  });

  it("sends a member with no factor on, with nothing to challenge", () => {
    expect(challengeGate(member("employee", { totpFactorIds: [] }))).toEqual({
      kind: "redirect",
      to: "/chat",
    });
  });

  it("always challenges an HR member at aal2 sent for a fresh proof", () => {
    const hr = member("hr", { aal: "aal2", freshTotpAt: Math.floor(Date.now() / 1000) });
    expect(challengeGate(hr)).toEqual({ kind: "redirect", to: "/admin/inbox" });
    expect(challengeGate(hr, { fresh: true })).toMatchObject({ kind: "challenge" });
  });
});

const now = 1_800_000_000;
const expiry = (secondsLeft: number) => ({
  expiresAt: new Date((now + secondsLeft) * 1000),
  version: 3,
});

const status = (
  state: SecondFactorStatus["state"],
  change: Partial<SecondFactorStatus> = {},
): SecondFactorStatus => ({
  state,
  isHr: true,
  ...assurance(),
  ...change,
});

describe("freshProof", () => {
  const at = (age: number | null, aal: "aal1" | "aal2" = "aal2") =>
    assurance({ aal, freshTotpAt: age === null ? null : now - age });

  it("accepts a code up to the limit and refuses one a second older", () => {
    expect(freshProof(at(passwordFreshSeconds - 1), passwordFreshSeconds, now)).toBe(true);
    expect(freshProof(at(passwordFreshSeconds), passwordFreshSeconds, now)).toBe(true);
    expect(freshProof(at(passwordFreshSeconds + 1), passwordFreshSeconds, now)).toBe(false);
  });

  it("refuses a session with no TOTP proof, at aal1, or with no assurance at all", () => {
    expect(freshProof(at(null), passwordFreshSeconds, now)).toBe(false);
    expect(freshProof(at(10, "aal1"), passwordFreshSeconds, now)).toBe(false);
    expect(freshProof(undefined, passwordFreshSeconds, now)).toBe(false);
  });
});

describe("the password change table", () => {
  const challenge = freshChallengePath("/auth/set-password");
  const reauthenticate = "/auth/set-password?error=reauthenticate";
  const viewer = pendingHr("enrol");
  const fresh = { aal: "aal2" as const, freshTotpAt: now - 10 };
  const stale = { aal: "aal2" as const, freshTotpAt: now - passwordFreshSeconds - 1 };

  it("names the challenge that always asks and returns to the form", () => {
    expect(challenge).toBe("/auth/two-factor?reason=fresh&returnTo=%2Fauth%2Fset-password");
  });

  // [cell, status, form (GET), submit (POST)]
  it.each([
    ["a: employee, no factor", status("ok", { isHr: false, totpFactorIds: [] }), "allow", "allow"],
    ["b: employee with a factor, aal1", status("ok", { isHr: false }), challenge, reauthenticate],
    ["b: employee, stale aal2", status("ok", { isHr: false, ...stale }), challenge, reauthenticate],
    ["b: employee, fresh aal2", status("ok", { isHr: false, ...fresh }), "allow", "allow"],
    ["c1: HR never enrolled", status("enrol", { registryEntry: "none" }), "allow", "allow"],
    [
      "c1: HR never enrolled, from a link",
      status("enrol", { registryEntry: "none", recovery: true }),
      "allow",
      "allow",
    ],
    [
      "c2: HR after a reset",
      status("enrol", { registryEntry: "reset" }),
      "/access-denied",
      "/access-denied",
    ],
    [
      "c2: HR after a reset, from a link",
      status("enrol", { registryEntry: "reset", recovery: true }),
      "/access-denied",
      "/access-denied",
    ],
    [
      "c2: expiry recorded, but not from a link",
      status("enrol", { registryEntry: "reset", passwordExpiry: expiry(60) }),
      "/access-denied",
      "/access-denied",
    ],
    [
      "c2: expiry recorded, from a link, past the deadline",
      status("enrol", { registryEntry: "reset", recovery: true, passwordExpiry: expiry(0) }),
      "/access-denied",
      "/access-denied",
    ],
    ["d: HR waiting on the challenge", status("challenge"), challenge, reauthenticate],
    [
      "d: HR, stale aal2",
      status("ok", { registryEntry: "trusted", ...stale }),
      challenge,
      reauthenticate,
    ],
    ["d: HR, fresh aal2", status("ok", { registryEntry: "trusted", ...fresh }), "allow", "allow"],
    ["e: HR reset-needed", status("reset-needed"), "/access-denied", "/access-denied"],
    ["f: a refused account", null, "allow", "allow"],
  ] as const)("%s: form %s, submit %s", (_cell, cellStatus, form, submit) => {
    const expected = (to: string) =>
      to === "allow" ? { kind: "allow" } : { kind: "redirect", to };
    expect(passwordChangeGate(viewer, cellStatus, { now })).toEqual(expected(form));
    expect(passwordChangeGate(viewer, cellStatus, { now, submit: true })).toEqual(expected(submit));
  });

  it("allows c2 once from a link before the deadline, carrying the expiry to use up", () => {
    const passwordExpiry = expiry(1);
    const cell = status("enrol", { registryEntry: "reset", recovery: true, passwordExpiry });
    for (const submit of [false, true]) {
      expect(passwordChangeGate(viewer, cell, { now, submit })).toEqual({
        kind: "allow",
        passwordExpiry,
      });
    }
  });

  it.each([
    ["no session", null, "/login"],
    [
      "an outage",
      { userId, email: "", membership: null, refusal: "unavailable" } as Viewer,
      "/unavailable",
    ],
  ])("never allows %s unread", (_case, who, to) => {
    expect(passwordChangeGate(who, null, { now })).toEqual({ kind: "redirect", to });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
