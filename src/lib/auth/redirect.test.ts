import { describe, expect, it } from "vitest";

import { safeRedirectPath, safeReturnTo } from "./redirect";
import { evilTargets } from "./redirect.test-cases";

describe("safeRedirectPath", () => {
  it.each(["/chat", "/admin/people", "/requests?status=open", "/forms#section"])(
    "keeps the same-site path %s",
    (target) => {
      expect(safeRedirectPath(target, "/fallback")).toBe(target);
    },
  );

  it.each([
    "https://evil.example",
    "http://evil.example/chat",
    "//evil.example",
    "//evil.example/chat",
    "/\\evil.example",
    "\\\\evil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    "javascript:alert(1)",
    "data:text/html,hello",
    "chat",
    "",
    " /chat",
  ])("rejects %j", (target) => {
    expect(safeRedirectPath(target, "/fallback")).toBe("/fallback");
  });

  it.each([undefined, null, 42, ["/chat"], { href: "/chat" }])(
    "rejects the non-string value %j",
    (target) => {
      expect(safeRedirectPath(target, null)).toBeNull();
    },
  );

  it("normalizes dot segments without leaving the site", () => {
    expect(safeRedirectPath("/chat/../../admin", "/fallback")).toBe("/admin");
  });

  it("keeps encoded slashes inside the path", () => {
    expect(safeRedirectPath("/%2F%2Fevil.example", "/fallback")).toBe("/%2F%2Fevil.example");
  });
});

describe("safeReturnTo", () => {
  it.each([
    "/chat",
    "/forms",
    "/requests?status=open",
    "/approvals",
    "/approvals/5f0c1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b",
    "/questions",
    "/policies",
    "/policies/annual-leave#s-1a2b3c4d5e6f7a8b",
    "/faq",
    "/faq/64b7f0c2a1b2c3d4e5f60710",
    "/notifications",
    "/admin",
    "/admin/people",
    "/admin/inbox#x",
  ])("returns to the application page %s", (target) => {
    expect(safeReturnTo(target, "/home")).toBe(target);
  });

  it.each(evilTargets)("falls back to home for %j", (target) => {
    expect(safeReturnTo(target, "/home")).toBe("/home");
  });

  it.each([undefined, null, 42, ["/chat"]])("falls back to home for %j", (target) => {
    expect(safeReturnTo(target, "/home")).toBe("/home");
  });

  it("returns to the password form only when the caller allows it", () => {
    expect(safeReturnTo("/auth/set-password", "/home")).toBe("/home");
    expect(safeReturnTo("/auth/set-password", "/home", { allowSetPassword: true })).toBe(
      "/auth/set-password",
    );
    expect(safeReturnTo("/auth/set-password?x=1", "/home", { allowSetPassword: true })).toBe(
      "/auth/set-password",
    );
    expect(safeReturnTo("//evil.example", "/home", { allowSetPassword: true })).toBe("/home");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
