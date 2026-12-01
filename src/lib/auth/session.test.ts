import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";
import { redirect } from "next/navigation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The session and policy modules are server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

const userId = "00000000-0000-4000-8000-0000000000e1";
let client: unknown;
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => client }));

// Stand-ins for the policy module, which only session.ts may import: the same error classes the
// session checks for, and a resolver each test controls.
const { AccessDenied, DataUnavailable, resolveCapabilities, assertCapabilities } = vi.hoisted(
  () => {
    class AccessDenied extends Error {
      constructor(readonly reason: string) {
        super(`Access denied: ${reason}.`);
      }
    }
    class DataUnavailable extends Error {}
    return {
      AccessDenied,
      DataUnavailable,
      resolveCapabilities: vi.fn(),
      assertCapabilities: vi.fn(),
    };
  },
);
vi.mock("@/lib/data/internal/policy", () => ({
  AccessDenied,
  DataUnavailable,
  resolveCapabilities,
  assertCapabilities,
}));

const { authorizeApiRequest, requireEmployeeAccess, viewerFor } = await import("./session");

/** A client whose Auth server verifies `userId`, or answers getUser with `userError`. */
function authClient(userError?: unknown) {
  return {
    auth: {
      getUser: async () =>
        userError
          ? { data: { user: null }, error: userError }
          : {
              data: { user: { id: userId, email: "pat.lee@example.com", factors: [] } },
              error: null,
            },
      getClaims: async () => ({
        data: { claims: { sub: userId, aal: "aal1", iat: 1_800_000_000, session_id: "s-1" } },
        error: null,
      }),
    },
  };
}

const capabilities = { role: "manager", managesPeople: false } as never;

beforeEach(() => {
  client = authClient();
  resolveCapabilities.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("viewerFor", () => {
  it("is null without a signed-in user", async () => {
    expect(
      await viewerFor({
        auth: { getUser: async () => ({ data: { user: null }, error: null }) },
      } as never),
    ).toBeNull();
  });

  it("gives the membership from the resolved capabilities", async () => {
    resolveCapabilities.mockResolvedValue(capabilities);
    expect(await viewerFor(authClient() as never)).toMatchObject({
      userId,
      email: "pat.lee@example.com",
      membership: { role: "manager", status: "active" },
      refusal: null,
      capabilities,
    });
  });

  it.each([
    ["no-membership", "no-membership"],
    ["invalid-identity", "no-membership"],
    ["no-person", "no-membership"],
    ["disabled", "disabled"],
    ["left", "disabled"],
  ] as const)("maps the refusal %s to %s, keeping the reason", async (reason, refusal) => {
    resolveCapabilities.mockRejectedValue(new AccessDenied(reason));
    expect(await viewerFor(authClient() as never)).toMatchObject({
      userId,
      membership: null,
      refusal,
      reason,
    });
  });

  it("is unavailable when the records cannot be read", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    resolveCapabilities.mockRejectedValue(new DataUnavailable());
    expect(await viewerFor(authClient() as never)).toMatchObject({ refusal: "unavailable" });
    expect(log).not.toHaveBeenCalled();
  });

  it("is unavailable, never a 500, on an unexpected error, which is logged without values (A3)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    resolveCapabilities.mockRejectedValue(new TypeError(`bad value for ${userId}`));
    expect(await viewerFor(authClient() as never)).toMatchObject({ refusal: "unavailable" });
    expect(log).toHaveBeenCalledWith("Session check failed: TypeError");
  });

  it("is unavailable, not signed out, when the Auth server cannot be reached (Hunter T6b2c 2)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const outage = new AuthRetryableFetchError("fetch failed", 0);
    expect(await viewerFor(authClient(outage) as never)).toMatchObject({ refusal: "unavailable" });
    expect(resolveCapabilities).not.toHaveBeenCalled();
  });

  it("is unavailable when creating the client fails (Hunter T6b2c L1)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = async () => {
      throw new Error("SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY must be set.");
    };
    expect(await viewerFor(failing)).toMatchObject({ refusal: "unavailable" });
  });

  it.each([429, 500, 503])(
    "is unavailable when the Auth server answers %s (Hunter T6b2c L2)",
    async (status) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const error = new AuthApiError("Auth server trouble", status, "unexpected_failure");
      expect(await viewerFor(authClient(error) as never)).toMatchObject({ refusal: "unavailable" });
    },
  );

  it("is signed out when the Auth server rejects the session", async () => {
    const error = new AuthApiError("invalid JWT", 401, "bad_jwt");
    expect(await viewerFor(authClient(error) as never)).toBeNull();
  });

  it("rethrows Next.js control flow untouched (Hunter T6b2c 2)", async () => {
    resolveCapabilities.mockImplementation(() => redirect("/somewhere"));
    await expect(viewerFor(authClient() as never)).rejects.toMatchObject({
      digest: expect.stringContaining("NEXT_REDIRECT"),
    });
  });
});

describe("the entry points", () => {
  it.each([
    ["unavailable", () => resolveCapabilities.mockRejectedValue(new DataUnavailable()), 503],
    [
      "no-membership",
      () => resolveCapabilities.mockRejectedValue(new AccessDenied("no-membership")),
      403,
    ],
  ] as const)("answer the API's %s with %s and no caching", async (error, arrange, status) => {
    arrange();
    const { response } = await authorizeApiRequest("employee");
    expect(response!.status).toBe(status);
    expect(await response!.json()).toEqual({ error });
    expect(response!.headers.get("cache-control")).toBe("private, no-store");
  });

  it("answers an API request without a session with 401", async () => {
    client = { auth: { getUser: async () => ({ data: { user: null }, error: null }) } };
    const { response } = await authorizeApiRequest("hr");
    expect(response!.status).toBe(401);
  });

  it("asserts the capabilities again on allow (A's T6b2b note 4)", async () => {
    resolveCapabilities.mockResolvedValue(capabilities);
    assertCapabilities.mockImplementationOnce(() => {
      throw new TypeError("Resolved capabilities are required.");
    });
    await expect(authorizeApiRequest("employee")).rejects.toThrow(TypeError);
    expect(assertCapabilities).toHaveBeenCalledWith(capabilities);
  });

  it("answers a manager in the HR API with 403 forbidden", async () => {
    resolveCapabilities.mockResolvedValue(capabilities);
    const { response } = await authorizeApiRequest("hr");
    expect(response!.status).toBe(403);
    expect(await response!.json()).toEqual({ error: "forbidden" });
  });

  it("sends a page to the unavailable page during an outage", async () => {
    resolveCapabilities.mockRejectedValue(new DataUnavailable());
    await expect(requireEmployeeAccess()).rejects.toMatchObject({
      digest: expect.stringContaining("/unavailable"),
    });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
