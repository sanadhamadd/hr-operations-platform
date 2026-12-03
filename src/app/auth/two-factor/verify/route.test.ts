import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mfa = { challengeAndVerify: vi.fn() };
const signOut = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { mfa, signOut } }),
}));

const getViewer = vi.fn();
vi.mock("@/lib/auth/session", () => ({ getViewer: () => getViewer() }));

const { POST } = await import("./route");

const userId = "00000000-0000-4000-8000-0000000000c1";
const trusted = "f0000000-0000-4000-8000-0000000000c1";
const code = "123456";

const pendingHr = (change: Record<string, unknown> = {}) => ({
  userId,
  email: "jordan.lee@example.com",
  membership: null,
  refusal: "second-factor",
  reason: "challenge",
  assurance: { aal: "aal1", freshTotpAt: null, recovery: false, totpFactorIds: [trusted] },
  ...change,
});

function verifyRequest(fields: Record<string, string>, origin = "http://127.0.0.1:3100") {
  return new NextRequest("http://127.0.0.1:3100/auth/two-factor/verify", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      origin,
      "sec-fetch-site": origin === "http://127.0.0.1:3100" ? "same-origin" : "cross-site",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(fields),
  });
}

const wrongCode = () =>
  new AuthApiError("Invalid TOTP code entered", 422, "mfa_verification_failed");

/** Each test uses a fresh account id, so the shared counter starts empty for it. */
let accountIndex = 0;

beforeEach(() => {
  vi.resetAllMocks();
  accountIndex += 1;
  getViewer.mockResolvedValue(
    pendingHr({ userId: `00000000-0000-4000-8000-${String(accountIndex).padStart(12, "0")}` }),
  );
  mfa.challengeAndVerify.mockResolvedValue({ data: {}, error: null });
  signOut.mockResolvedValue({ error: null });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /auth/two-factor/verify", () => {
  it("verifies the factor chosen on the server and returns to the checked target", async () => {
    const response = await POST(
      verifyRequest({
        code,
        returnTo: "/admin/people",
        factorId: "f0000000-0000-4000-8000-0000000000ff",
      }),
    );
    expect(mfa.challengeAndVerify).toHaveBeenCalledWith({ factorId: trusted, code });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/admin/people");
  });

  it("rejects a form from another site before anything else", async () => {
    const response = await POST(verifyRequest({ code }, "https://evil.example"));
    expect(response.status).toBe(403);
    expect(getViewer).not.toHaveBeenCalled();
    expect(mfa.challengeAndVerify).not.toHaveBeenCalled();
  });

  it.each([
    ["a disabled account", { refusal: "disabled", reason: "disabled" }, "/access-denied"],
    ["no membership", { refusal: "no-membership", reason: undefined }, "/access-denied"],
    ["a changed decision (reset-needed)", { reason: "reset-needed" }, "/access-denied"],
    ["an outage", { refusal: "unavailable", reason: undefined }, "/unavailable"],
  ])("refuses %s without a verify", async (_case, change, location) => {
    getViewer.mockResolvedValue(pendingHr(change));
    const response = await POST(verifyRequest({ code }));
    expect(response.headers.get("location")).toBe(location);
    expect(mfa.challengeAndVerify).not.toHaveBeenCalled();
  });

  it("answers a wrong code with one message, never carrying the code", async () => {
    mfa.challengeAndVerify.mockResolvedValue({ data: null, error: wrongCode() });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await POST(verifyRequest({ code, returnTo: "/admin/people" }));
    const location = response.headers.get("location")!;
    expect(location).toBe("/auth/two-factor?returnTo=%2Fadmin%2Fpeople&error=code");
    expect(location).not.toContain(code);
    expect(await response.text()).not.toContain(code);
    expect(log).not.toHaveBeenCalled();
  });

  it("refuses the sixth try after five wrong codes without calling Auth, a correct code included", async () => {
    mfa.challengeAndVerify.mockResolvedValue({ data: null, error: wrongCode() });
    for (let n = 0; n < 5; n += 1) await POST(verifyRequest({ code }));
    expect(mfa.challengeAndVerify).toHaveBeenCalledTimes(5);

    mfa.challengeAndVerify.mockResolvedValue({ data: {}, error: null });
    const response = await POST(verifyRequest({ code }));
    expect(response.headers.get("location")).toContain("error=limited");
    expect(mfa.challengeAndVerify).toHaveBeenCalledTimes(5);
  });

  it("records nothing for a success", async () => {
    for (let n = 0; n < 6; n += 1) {
      expect((await POST(verifyRequest({ code }))).headers.get("location")).toBe("/admin/inbox");
    }
    expect(mfa.challengeAndVerify).toHaveBeenCalledTimes(6);
  });

  it.each([
    ["Auth cannot be reached", new AuthRetryableFetchError("fetch failed", 0)],
    ["Auth answers 500", new AuthApiError("trouble", 500, "unexpected_failure")],
  ])("fails closed to /unavailable when %s, recording nothing", async (_case, error) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mfa.challengeAndVerify.mockResolvedValue({ data: null, error });
    for (let n = 0; n < 6; n += 1) {
      expect((await POST(verifyRequest({ code }))).headers.get("location")).toBe("/unavailable");
    }
    expect(mfa.challengeAndVerify).toHaveBeenCalledTimes(6);
    for (const [line] of log.mock.calls) expect(String(line)).not.toContain(code);
  });

  it("fails closed to /unavailable when the call throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mfa.challengeAndVerify.mockRejectedValue(new Error("socket hang up"));
    expect((await POST(verifyRequest({ code }))).headers.get("location")).toBe("/unavailable");
  });

  it("tells the member to wait when Auth's own limit answers, recording nothing", async () => {
    mfa.challengeAndVerify.mockResolvedValue({
      data: null,
      error: new AuthApiError("rate limited", 429, "over_request_rate_limit"),
    });
    expect((await POST(verifyRequest({ code }))).headers.get("location")).toContain(
      "error=limited",
    );
    mfa.challengeAndVerify.mockResolvedValue({ data: {}, error: null });
    expect((await POST(verifyRequest({ code }))).headers.get("location")).toBe("/admin/inbox");
  });

  it("signs this browser out and explains at sign-in once the hook has locked the factor", async () => {
    mfa.challengeAndVerify.mockResolvedValue({
      data: null,
      error: new AuthApiError("Too many codes did not work.", 403, "mfa_verification_rejected"),
    });
    const response = await POST(verifyRequest({ code }));
    expect(response.headers.get("location")).toBe("/login?error=second-factor-locked");
    expect(signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  it("still fails closed for any other 403", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mfa.challengeAndVerify.mockResolvedValue({
      data: null,
      error: new AuthApiError("forbidden", 403, "insufficient_aal"),
    });
    expect((await POST(verifyRequest({ code }))).headers.get("location")).toBe("/unavailable");
    expect(signOut).not.toHaveBeenCalled();
  });

  it.each(["", "12345", "1234567", "abcdef", "12 456"])(
    "asks again for a malformed code %j without calling Auth",
    async (value) => {
      const response = await POST(verifyRequest({ code: value }));
      expect(response.headers.get("location")).toContain("error=code");
      expect(mfa.challengeAndVerify).not.toHaveBeenCalled();
    },
  );

  it("returns a recovery session to the password form, and only that one", async () => {
    getViewer.mockResolvedValue(
      pendingHr({
        assurance: { aal: "aal1", freshTotpAt: null, recovery: true, totpFactorIds: [trusted] },
      }),
    );
    const recovered = await POST(verifyRequest({ code, returnTo: "/auth/set-password" }));
    expect(recovered.headers.get("location")).toBe("/auth/set-password");

    getViewer.mockResolvedValue(pendingHr());
    const ordinary = await POST(verifyRequest({ code, returnTo: "/auth/set-password" }));
    expect(ordinary.headers.get("location")).toBe("/admin/inbox");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
