import { describe, expect, it } from "vitest";

import {
  decideAccess,
  homePathFor,
  isProtectedPath,
  unhandledDecision,
  type Membership,
  type Refusal,
  type Viewer,
} from "./access";

/** A viewer as the session builds it: a membership comes with its resolved capabilities. */
function viewer(membership: Membership | null, refusal: Refusal | null = null): Viewer {
  return {
    userId: "00000000-0000-4000-8000-000000000001",
    email: "a@example.com",
    membership,
    refusal,
    ...(membership ? { capabilities: {} } : {}),
  };
}

describe("decideAccess", () => {
  it.each([
    ["no session", null, "employee", "unauthenticated"],
    ["no session", null, "hr", "unauthenticated"],
    ["no membership", viewer(null, "no-membership"), "employee", "no-membership"],
    ["no membership", viewer(null, "no-membership"), "hr", "no-membership"],
    ["a disabled member", viewer(null, "disabled"), "employee", "disabled"],
    ["a disabled member", viewer(null, "disabled"), "hr", "disabled"],
    ["a pending second factor", viewer(null, "second-factor"), "employee", "second-factor"],
    ["a pending second factor", viewer(null, "second-factor"), "hr", "second-factor"],
    ["an outage", viewer(null, "unavailable"), "employee", "unavailable"],
    ["an outage", viewer(null, "unavailable"), "hr", "unavailable"],
    ["an active employee", viewer({ role: "employee", status: "active" }), "employee", "allow"],
    ["an active employee", viewer({ role: "employee", status: "active" }), "hr", "forbidden"],
    ["an active manager", viewer({ role: "manager", status: "active" }), "employee", "allow"],
    ["an active manager", viewer({ role: "manager", status: "active" }), "hr", "forbidden"],
    ["an active HR member", viewer({ role: "hr", status: "active" }), "employee", "allow"],
    ["an active HR member", viewer({ role: "hr", status: "active" }), "hr", "allow"],
  ] as const)("gives %s in the %s area: %s", (_label, input, area, expected) => {
    expect(decideAccess(input, area)).toBe(expected);
  });

  // An inconsistent viewer is refused, never allowed.
  it.each([
    [
      "a refusal next to a membership",
      viewer({ role: "hr", status: "active" }, "disabled"),
      "disabled",
    ],
    [
      "a pending second factor next to a membership",
      viewer({ role: "hr", status: "active" }, "second-factor"),
      "second-factor",
    ],
    [
      "an outage next to a membership",
      viewer({ role: "hr", status: "active" }, "unavailable"),
      "unavailable",
    ],
    ["neither a membership nor a refusal", viewer(null), "no-membership"],
    [
      "a membership without resolved capabilities",
      { ...viewer({ role: "hr", status: "active" }), capabilities: undefined },
      "no-membership",
    ],
    ["an unknown role", viewer({ role: "owner" as never, status: "active" }), "no-membership"],
    ["a membership that is not active", viewer({ role: "hr", status: "disabled" }), "disabled"],
  ] as const)("refuses %s", (_label, input, expected) => {
    expect(decideAccess(input, "hr")).toBe(expected);
    expect(decideAccess(input, "employee")).toBe(expected);
  });
});

describe("unhandledDecision", () => {
  it("refuses a decision no switch knows", () => {
    expect(() => unhandledDecision("step-up" as never)).toThrow(/Unhandled access decision/);
  });
});

describe("homePathFor", () => {
  it("sends each role to its own portal", () => {
    expect(homePathFor("employee")).toBe("/chat");
    expect(homePathFor("manager")).toBe("/chat");
    expect(homePathFor("hr")).toBe("/admin/inbox");
  });
});

describe("isProtectedPath", () => {
  it.each([
    "/chat",
    "/forms",
    "/requests",
    "/approvals",
    "/approvals/5f0c1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b",
    "/questions",
    "/policies",
    "/policies/annual-leave",
    "/faq",
    "/faq/64b7f0c2a1b2c3d4e5f60710",
    "/notifications",
    "/admin",
    "/admin/people",
    "/api/session",
    "/api/admin/access",
  ])("protects %s", (path) => {
    expect(isProtectedPath(path)).toBe(true);
  });

  it.each([
    "/",
    "/login",
    "/auth/confirm",
    "/access-denied",
    "/chatter",
    "/administrator",
    "/policiesx",
    "/faqx",
    "/approvalsx",
    "/questionsx",
  ])("does not require a session for %s", (path) => {
    expect(isProtectedPath(path)).toBe(false);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
