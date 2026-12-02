import { describe, expect, it } from "vitest";

import type { Assurance, Viewer } from "./access";
import { evilTargets } from "./redirect.test-cases";
import { challengeGate, passwordChangeDetour } from "./two-factor";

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

  it("uses one of two trusted factors by its own choice (B's T10a2 note 6)", () => {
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

  describe("the password form as a return target (B's T10a2 note 1)", () => {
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

  it("always challenges an HR member at aal2 sent for a fresh proof (M2)", () => {
    const hr = member("hr", { aal: "aal2", freshTotpAt: Math.floor(Date.now() / 1000) });
    expect(challengeGate(hr)).toEqual({ kind: "redirect", to: "/admin/inbox" });
    expect(challengeGate(hr, { fresh: true })).toMatchObject({ kind: "challenge" });
  });
});

describe("passwordChangeDetour", () => {
  it.each([
    ["challenge", "/auth/two-factor?returnTo=%2Fauth%2Fset-password"],
    ["reset-needed", "/access-denied"],
    ["enrol", null],
  ])("sends an HR member at %s to %s", (state, path) => {
    expect(passwordChangeDetour(pendingHr(state))).toBe(path);
  });

  it("leaves everyone else alone", () => {
    expect(passwordChangeDetour(member("hr", { aal: "aal2" }))).toBeNull();
    expect(passwordChangeDetour(null)).toBeNull();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
