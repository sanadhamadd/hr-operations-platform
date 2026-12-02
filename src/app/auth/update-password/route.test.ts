import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = {
  getUser: vi.fn(),
  updateUser: vi.fn(),
  signOut: vi.fn(),
};
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth }) }));
const getViewer = vi.fn();
vi.mock("@/lib/auth/session", () => ({ getViewer: () => getViewer() }));

const { POST } = await import("./route");

const password = "a-new-password-long-enough";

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

describe("POST /auth/update-password", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    auth.getUser.mockResolvedValue({
      data: { user: { id: "user-1", email: "someone@example.com" } },
    });
    auth.updateUser.mockResolvedValue({ error: null });
    getViewer.mockResolvedValue({ refusal: null, membership: { role: "employee" } });
  });

  it.each([
    ["challenge", "/auth/two-factor?returnTo=%2Fauth%2Fset-password"],
    ["reset-needed", "/access-denied"],
  ])(
    "sends an HR member whose second factor is %s elsewhere without changing the password",
    async (reason, location) => {
      getViewer.mockResolvedValue({ refusal: "second-factor", reason, membership: null });
      const response = await POST(saveRequest());
      expect(response.headers.get("location")).toBe(location);
      expect(auth.updateUser).not.toHaveBeenCalled();
    },
  );

  it("lets an HR member with no factor yet keep the invitation's first password", async () => {
    getViewer.mockResolvedValue({ refusal: "second-factor", reason: "enrol", membership: null });
    auth.signOut.mockResolvedValue({ error: null });
    const response = await POST(saveRequest());
    expect(auth.updateUser).toHaveBeenCalledWith({ password });
    expect(response.headers.get("location")).toBe("/login?notice=password-changed");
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
