import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const auth = {
  getUser: vi.fn(),
  updateUser: vi.fn(),
  signOut: vi.fn(),
};
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth }) }));
const getViewer = vi.fn();
// The real secondFactorStatus, over the viewer each test gives; only the session read is stood in.
vi.mock("@/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/session")>()),
  getViewer: () => getViewer(),
}));
vi.mock("@/lib/data/internal/policy", () => ({}));
const consumePasswordExpiry = vi.fn();
vi.mock("@/lib/data/access/password-expiry", () => ({
  consumePasswordExpiry: (...args: unknown[]) => consumePasswordExpiry(...args),
}));

const { POST } = await import("./route");

const password = "a-new-password-long-enough";
const userId = "00000000-0000-4000-8000-000000000001";

function saveRequest() {
  return new NextRequest("http://127.0.0.1:3100/auth/update-password", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      origin: "http://127.0.0.1:3100",
      "sec-fetch-site": "same-origin",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ password, confirmPassword: password }),
  });
}

const assurance = (change: Record<string, unknown> = {}) => ({
  aal: "aal1",
  freshTotpAt: null,
  recovery: false,
  totpFactorIds: [],
  ...change,
});

/** An HR member whose second factor is in `reason`, as the session builds them. */
const pendingHr = (reason: string, change: Record<string, unknown> = {}) => ({
  userId,
  email: "jordan.lee@example.com",
  membership: null,
  refusal: "second-factor",
  reason,
  registryEntry: "none",
  assurance: assurance(),
  ...change,
});

const passwordExpiry = () => ({ expiresAt: new Date(Date.now() + 3_600_000), version: 2 });

describe("POST /auth/update-password", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    consumePasswordExpiry.mockReset();
    auth.updateUser.mockResolvedValue({ error: null });
    auth.signOut.mockResolvedValue({ error: null });
    getViewer.mockResolvedValue({
      userId,
      email: "someone@example.com",
      refusal: null,
      membership: { role: "employee", status: "active" },
      capabilities: {},
      assurance: assurance(),
    });
  });

  it.each([
    ["no session", null, "/login"],
    ["an outage", { userId, email: "", refusal: "unavailable", membership: null }, "/unavailable"],
    [
      "an HR member waiting on the challenge",
      pendingHr("challenge", { registryEntry: "trusted" }),
      "/auth/set-password?error=reauthenticate",
    ],
    ["an HR member whose factors are not trusted", pendingHr("reset-needed"), "/access-denied"],
    [
      "an HR member after a reset",
      pendingHr("enrol", { registryEntry: "reset" }),
      "/access-denied",
    ],
    [
      "an HR member after a reset whose expiry is recorded, but not from a reset link",
      pendingHr("enrol", { registryEntry: "reset", passwordExpiry: passwordExpiry() }),
      "/access-denied",
    ],
    [
      "an employee with an authenticator and no recent code",
      {
        userId,
        email: "",
        refusal: null,
        membership: { role: "employee", status: "active" },
        capabilities: {},
        assurance: assurance({ aal: "aal2", totpFactorIds: ["f1"], freshTotpAt: 1 }),
      },
      "/auth/set-password?error=reauthenticate",
    ],
  ])("refuses %s without changing the password", async (_case, viewer, location) => {
    getViewer.mockResolvedValue(viewer);
    const response = await POST(saveRequest());
    expect(response.headers.get("location")).toBe(location);
    expect(auth.updateUser).not.toHaveBeenCalled();
    expect(consumePasswordExpiry).not.toHaveBeenCalled();
  });

  it("lets an HR member with no factor yet keep the invitation's first password", async () => {
    getViewer.mockResolvedValue(pendingHr("enrol"));
    const response = await POST(saveRequest());
    expect(auth.updateUser).toHaveBeenCalledWith({ password });
    expect(response.headers.get("location")).toBe("/login?notice=password-changed");
    expect(consumePasswordExpiry).not.toHaveBeenCalled();
  });

  describe("after a reset that expired the password, from a reset link", () => {
    const expiry = passwordExpiry();
    const viewer = pendingHr("enrol", {
      registryEntry: "reset",
      passwordExpiry: expiry,
      assurance: assurance({ recovery: true }),
    });

    it("uses the expiry up first, then changes the password", async () => {
      getViewer.mockResolvedValue(viewer);
      consumePasswordExpiry.mockImplementation(async () => {
        expect(auth.updateUser).not.toHaveBeenCalled();
        return true;
      });
      const response = await POST(saveRequest());
      expect(consumePasswordExpiry).toHaveBeenCalledWith(userId, expiry);
      expect(auth.updateUser).toHaveBeenCalledWith({ password });
      expect(response.headers.get("location")).toBe("/login?notice=password-changed");
    });

    it("refuses when another request used it first, without calling Auth", async () => {
      getViewer.mockResolvedValue(viewer);
      consumePasswordExpiry.mockResolvedValue(false);
      const response = await POST(saveRequest());
      expect(response.headers.get("location")).toBe("/access-denied");
      expect(auth.updateUser).not.toHaveBeenCalled();
    });

    it("fails closed when the expiry cannot be checked", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      getViewer.mockResolvedValue(viewer);
      consumePasswordExpiry.mockRejectedValue(new Error("MongoServerSelectionError"));
      const response = await POST(saveRequest());
      expect(response.headers.get("location")).toBe("/unavailable");
      expect(auth.updateUser).not.toHaveBeenCalled();
    });
  });

  it("says the code comes first when Auth refuses the change for its assurance level", async () => {
    auth.updateUser.mockResolvedValue({ error: { code: "insufficient_aal", status: 403 } });
    const response = await POST(saveRequest());
    expect(response.headers.get("location")).toBe("/auth/set-password?error=second-factor");
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it("ends every session after a change and sends the user to sign in", async () => {
    auth.signOut.mockResolvedValue({ error: null });

    const response = await POST(saveRequest());

    expect(auth.signOut).toHaveBeenCalledWith({ scope: "global" });
    expect(response.headers.get("location")).toBe("/login?notice=password-changed");
  });

  it("does not claim success when the sessions could not be ended", async () => {
    auth.signOut.mockResolvedValue({ error: { code: "unexpected_failure", status: 500 } });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await POST(saveRequest());

    expect(response.headers.get("location")).toBe("/auth/set-password?error=signout");
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).toContain("unexpected_failure");
    expect(line).not.toContain("someone@example.com");
    expect(line).not.toContain(password);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
