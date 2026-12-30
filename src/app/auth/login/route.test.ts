import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = { signInWithPassword: vi.fn(), signOut: vi.fn() };
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth }) }));

const viewerAfterSignIn = vi.fn();
vi.mock("@/lib/auth/session", () => ({ viewerAfterSignIn: () => viewerAfterSignIn() }));

/** The request's cookie store, with the cookies the sign-in has just written. */
const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    delete: (name: string) => jar.delete(name),
  }),
}));

const { POST } = await import("./route");
const { evilTargets } = await import("@/lib/auth/redirect.test-cases");

function signInRequest(next?: string) {
  return new NextRequest("http://127.0.0.1:3100/auth/login", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      origin: "http://127.0.0.1:3100",
      "sec-fetch-site": "same-origin",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      email: "pat.lee@example.com",
      password: "a-long-password",
      ...(next === undefined ? {} : { next }),
    }),
  });
}

const refused = { userId: "u", email: "", membership: null };
const allowedManager = {
  ...refused,
  membership: { role: "manager", status: "active" },
  refusal: null,
  capabilities: {},
};

describe("POST /auth/login", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    jar.clear();
    jar.set("sb-127-auth-token.0", "part-0");
    jar.set("sb-127-auth-token.1", "part-1");
    jar.set("theme", "dark");
    auth.signInWithPassword.mockResolvedValue({ error: null });
  });

  // The login route and the challenge share safeReturnTo.
  it.each(evilTargets)("sends a member home instead of to %j", async (next) => {
    viewerAfterSignIn.mockResolvedValue(allowedManager);
    expect((await POST(signInRequest(next))).headers.get("location")).toBe("/chat");
  });

  it.each(evilTargets)("gives the challenge no return target for %j", async (next) => {
    viewerAfterSignIn.mockResolvedValue({
      ...refused,
      refusal: "second-factor",
      reason: "challenge",
    });
    expect((await POST(signInRequest(next))).headers.get("location")).toBe("/auth/two-factor");
  });

  it("sends an allowed member home", async () => {
    viewerAfterSignIn.mockResolvedValue({
      ...refused,
      membership: { role: "manager", status: "active" },
      refusal: null,
      capabilities: {},
    });
    const response = await POST(signInRequest());
    expect(response.headers.get("location")).toBe("/chat");
    expect(auth.signOut).not.toHaveBeenCalled();
    expect(jar.has("sb-127-auth-token.0")).toBe(true);
  });

  it.each([
    ["challenge", undefined, "/auth/two-factor"],
    ["challenge", "/admin/people", "/auth/two-factor?returnTo=%2Fadmin%2Fpeople"],
    // Setting up an authenticator never returns anywhere: HR pages stay shut until it is confirmed.
    ["enrol", "/admin/people", "/auth/enrol"],
    ["reset-needed", undefined, "/access-denied"],
  ])(
    "keeps the session of an HR member whose second factor is %s (next %s) and sends them to %s",
    async (reason, next, location) => {
      viewerAfterSignIn.mockResolvedValue({ ...refused, refusal: "second-factor", reason });
      const response = await POST(signInRequest(next));
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(location);
      expect(auth.signOut).not.toHaveBeenCalled();
      expect(jar.has("sb-127-auth-token.0")).toBe(true);
    },
  );

  it.each(["no-membership", "disabled", "unavailable"] as const)(
    "refuses %s, signing out locally and clearing the session cookies",
    async (refusal) => {
      viewerAfterSignIn.mockResolvedValue({ ...refused, refusal });
      auth.signOut.mockResolvedValue({ error: null });
      const response = await POST(signInRequest());
      expect(response.headers.get("location")).toBe(`/login?error=${refusal}`);
      expect(auth.signOut).toHaveBeenCalledWith({ scope: "local" });
      expect([...jar.keys()]).toEqual(["theme"]);
    },
  );

  it("words a person who has left as no longer active, still refusing as disabled", async () => {
    viewerAfterSignIn.mockResolvedValue({ ...refused, refusal: "disabled", reason: "left" });
    auth.signOut.mockResolvedValue({ error: null });
    const response = await POST(signInRequest());
    expect(response.headers.get("location")).toBe("/login?error=left");
    expect([...jar.keys()]).toEqual(["theme"]);
  });

  it("still clears the session cookies when the sign-out fails", async () => {
    viewerAfterSignIn.mockResolvedValue({ ...refused, refusal: "disabled" });
    auth.signOut.mockResolvedValue({ error: { status: 500, message: "unavailable" } });
    await POST(signInRequest());
    expect([...jar.keys()]).toEqual(["theme"]);

    jar.set("sb-127-auth-token", "whole");
    auth.signOut.mockRejectedValue(new Error("network down"));
    const response = await POST(signInRequest());
    expect(response.headers.get("location")).toBe("/login?error=disabled");
    expect([...jar.keys()]).toEqual(["theme"]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
