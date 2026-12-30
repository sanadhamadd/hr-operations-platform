import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";
import { redirect } from "next/navigation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FreshProofExpired } from "./fresh-code";

// The session and policy modules are server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

const userId = "00000000-0000-4000-8000-0000000000e1";
let client: unknown;
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => client }));

// The request's headers, as the proxy left them; only the page path header is read.
let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));

// Stand-ins for the policy module, which only session.ts may import: the same error classes the
// session checks for, and a resolver each test controls.
const { AccessDenied, DataUnavailable, resolveCapabilities, assertCapabilities, issued } =
  vi.hoisted(() => {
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
      /** What the stand-in isCapabilities accepts, as the real registry would. */
      issued: new WeakSet<object>(),
    };
  });
vi.mock("@/lib/data/internal/policy", () => ({
  AccessDenied,
  DataUnavailable,
  resolveCapabilities,
  assertCapabilities,
  isCapabilities: (value: unknown) =>
    typeof value === "object" && value !== null && issued.has(value),
}));

const {
  assertFreshProof,
  authorizeApiRequest,
  enrolmentContext,
  requireEmployeeAccess,
  requireHrAccess,
  requireHrAction,
  secondFactorStatus,
  sensitiveChangeFreshSeconds,
  viewerFor,
} = await import("./session");

/** A client whose Auth server verifies `userId`, or answers getUser with `userError`. */
function authClient(
  userError?: unknown,
  { aal = "aal1", amr = [] as unknown[], factors = [] as unknown[] } = {},
) {
  return {
    auth: {
      getUser: async () =>
        userError
          ? { data: { user: null }, error: userError }
          : {
              data: { user: { id: userId, email: "pat.lee@example.com", factors } },
              error: null,
            },
      getClaims: async () => ({
        data: { claims: { sub: userId, aal, amr, iat: 1_800_000_000, session_id: "s-1" } },
        error: null,
      }),
    },
  };
}

const capabilities = { role: "manager", managesPeople: false } as never;
issued.add(capabilities);
const hrCapabilities = { role: "hr", managesPeople: false } as never;
issued.add(hrCapabilities);
/** What the policy module returns for an HR member whose second factor is not in order. */
const pending = (state: string) =>
  Object.freeze({ authUserId: userId, state, registryEntry: "trusted" });
const aal1Assurance = { aal: "aal1", freshTotpAt: null, recovery: false, totpFactorIds: [] };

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

  it.each(["challenge", "enrol", "reset-needed"])(
    "refuses an HR member whose second factor is %s, keeping the state as the reason",
    async (state) => {
      resolveCapabilities.mockResolvedValue(pending(state));
      const viewer = await viewerFor(authClient() as never);
      expect(viewer).toEqual({
        userId,
        email: "pat.lee@example.com",
        membership: null,
        refusal: "second-factor",
        reason: state,
        registryEntry: "trusted",
        assurance: aal1Assurance,
      });
    },
  );

  it("carries how the session was signed in, never a code or secret", async () => {
    resolveCapabilities.mockResolvedValue(hrCapabilities);
    const totp = {
      id: "f0000000-0000-4000-8000-000000000001",
      factor_type: "totp",
      status: "verified",
    };
    const client = authClient(undefined, {
      aal: "aal2",
      amr: [
        { method: "otp", timestamp: 1_799_999_000 },
        { method: "totp", timestamp: 1_799_999_100 },
        { method: "totp", timestamp: 1_799_999_200 },
      ],
      factors: [
        totp,
        { ...totp, id: "f0000000-0000-4000-8000-000000000002", status: "unverified" },
      ],
    });
    expect((await viewerFor(client as never))?.assurance).toEqual({
      aal: "aal2",
      freshTotpAt: 1_799_999_200,
      recovery: true,
      totpFactorIds: [totp.id],
    });
  });

  it("refuses a resolved value that only looks like capabilities", async () => {
    resolveCapabilities.mockResolvedValue({ role: "hr", managesPeople: true });
    expect(await viewerFor(authClient() as never)).toMatchObject({
      membership: null,
      refusal: "second-factor",
    });
  });

  it("is unavailable when the records cannot be read", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    resolveCapabilities.mockRejectedValue(new DataUnavailable());
    expect(await viewerFor(authClient() as never)).toMatchObject({ refusal: "unavailable" });
    expect(log).not.toHaveBeenCalled();
  });

  it("is unavailable, never a 500, on an unexpected error, which is logged without values", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    resolveCapabilities.mockRejectedValue(new TypeError(`bad value for ${userId}`));
    expect(await viewerFor(authClient() as never)).toMatchObject({ refusal: "unavailable" });
    expect(log).toHaveBeenCalledWith("Session check failed: TypeError");
  });

  it("is unavailable, not signed out, when the Auth server cannot be reached", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const outage = new AuthRetryableFetchError("fetch failed", 0);
    expect(await viewerFor(authClient(outage) as never)).toMatchObject({ refusal: "unavailable" });
    expect(resolveCapabilities).not.toHaveBeenCalled();
  });

  it("is unavailable when creating the client fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = async () => {
      throw new Error("SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY must be set.");
    };
    expect(await viewerFor(failing)).toMatchObject({ refusal: "unavailable" });
  });

  it.each([429, 500, 503])("is unavailable when the Auth server answers %s", async (status) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new AuthApiError("Auth server trouble", status, "unexpected_failure");
    expect(await viewerFor(authClient(error) as never)).toMatchObject({ refusal: "unavailable" });
  });

  it("is signed out when the Auth server rejects the session", async () => {
    const error = new AuthApiError("invalid JWT", 401, "bad_jwt");
    expect(await viewerFor(authClient(error) as never)).toBeNull();
  });

  it("rethrows Next.js control flow untouched", async () => {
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

  it("asserts the capabilities again on allow", async () => {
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

  it.each(["employee", "hr"] as const)(
    "answers a pending second factor in the %s API with 403 second-factor",
    async (area) => {
      resolveCapabilities.mockResolvedValue(pending("challenge"));
      const { response } = await authorizeApiRequest(area);
      expect(response!.status).toBe(403);
      expect(await response!.json()).toEqual({ error: "second-factor" });
      expect(response!.headers.get("cache-control")).toBe("private, no-store");
    },
  );

  it("lets an HR member with a second factor in order into the HR API", async () => {
    resolveCapabilities.mockResolvedValue(hrCapabilities);
    const { viewer } = await authorizeApiRequest("hr");
    expect(viewer).toMatchObject({ membership: { role: "hr" }, capabilities: hrCapabilities });
  });

  it.each([
    ["challenge", "/auth/two-factor"],
    ["enrol", "/auth/enrol"],
    ["reset-needed", "/access-denied"],
  ])("sends a page with a pending second factor (%s) to %s", async (state, path) => {
    resolveCapabilities.mockResolvedValue(pending(state));
    await expect(requireEmployeeAccess()).rejects.toMatchObject({
      digest: expect.stringContaining(`;${path};`),
    });
  });

  describe("the page a challenge returns to", () => {
    afterEach(() => {
      requestHeaders = new Headers();
    });

    const challengeTarget = async (path: string | null) => {
      requestHeaders = new Headers(path === null ? {} : { "x-request-path": path });
      resolveCapabilities.mockResolvedValue(pending("challenge"));
      const error = await requireHrAccess().catch((thrown) => thrown);
      return String(error.digest).split(";")[2];
    };

    it("is the page being opened, by its path", async () => {
      expect(await challengeTarget("/admin/people/64b7f0c2a1b2c3d4e5f60710/history")).toBe(
        "/auth/two-factor?returnTo=%2Fadmin%2Fpeople%2F64b7f0c2a1b2c3d4e5f60710%2Fhistory",
      );
    });

    it.each([
      ["no header", null],
      ["another site", "//evil.example/admin"],
      ["a backslash path", "/\\evil.example/admin"],
      ["a path with a page link", "/admin/people?after=eyJpZCI6IngifQ"],
      ["a path with a fragment", "/admin/people#x"],
      ["an auth page", "/auth/two-factor"],
      ["a page outside the portals", "/login"],
    ])("is home for %s", async (_case, path) => {
      expect(await challengeTarget(path)).toBe("/auth/two-factor");
    });

    it.each([
      ["next-router-prefetch", "1"],
      ["purpose", "prefetch"],
    ])(
      "is home on a prefetch (%s), whose path header the proxy never replaced",
      async (name, value) => {
        requestHeaders = new Headers({
          "x-request-path": "/admin/people/64b7f0c2a1b2c3d4e5f60710",
          [name]: value,
        });
        resolveCapabilities.mockResolvedValue(pending("challenge"));
        const error = await requireHrAccess().catch((thrown) => thrown);
        expect(String(error.digest).split(";")[2]).toBe("/auth/two-factor");
      },
    );

    it("never changes where enrol and reset-needed go", async () => {
      requestHeaders = new Headers({ "x-request-path": "/admin/people" });
      for (const [state, path] of [
        ["enrol", "/auth/enrol"],
        ["reset-needed", "/access-denied"],
      ]) {
        resolveCapabilities.mockResolvedValue(pending(state));
        await expect(requireHrAccess()).rejects.toMatchObject({
          digest: expect.stringContaining(`;${path};`),
        });
      }
    });
  });
});

describe("requireHrAction", () => {
  const now = 1_800_000_000;
  const totp = {
    id: "f0000000-0000-4000-8000-000000000001",
    factor_type: "totp",
    status: "verified",
  };
  /** An HR session at aal2 whose newest code is `age` seconds old. */
  const hrAt = (age: number) => {
    client = authClient(undefined, {
      aal: "aal2",
      amr: [{ method: "totp", timestamp: now - age }],
      factors: [totp],
    });
    resolveCapabilities.mockResolvedValue(hrCapabilities);
  };

  it("gives an HR member with a second factor in order the viewer and capabilities", async () => {
    hrAt(10);
    const result = await requireHrAction({ now });
    expect(result.response).toBeUndefined();
    expect(result.capabilities).toBe(hrCapabilities);
    expect(result.viewer).toMatchObject({ membership: { role: "hr" } });
    expect(assertCapabilities).toHaveBeenCalledWith(hrCapabilities);
  });

  it.each([
    [
      "no session",
      () => (client = authClient(new AuthApiError("no", 401, "bad_jwt"))),
      401,
      "unauthenticated",
    ],
    [
      "an outage",
      () => resolveCapabilities.mockRejectedValue(new DataUnavailable()),
      503,
      "unavailable",
    ],
    [
      "a pending second factor",
      () => resolveCapabilities.mockResolvedValue(pending("challenge")),
      403,
      "second-factor",
    ],
    ["a manager", () => resolveCapabilities.mockResolvedValue(capabilities), 403, "forbidden"],
    [
      "a disabled account",
      () => resolveCapabilities.mockRejectedValue(new AccessDenied("disabled")),
      403,
      "forbidden",
    ],
  ] as const)("answers %s with %s and no capabilities", async (_case, arrange, status, error) => {
    arrange();
    const result = await requireHrAction({ freshWithin: sensitiveChangeFreshSeconds, now });
    expect(result.capabilities).toBeUndefined();
    expect(result.response!.status).toBe(status);
    expect(await result.response!.json()).toEqual({ error });
    expect(result.response!.headers.get("cache-control")).toBe("private, no-store");
  });

  it("accepts a code up to freshWithin seconds old and asks for a new one after", async () => {
    hrAt(sensitiveChangeFreshSeconds);
    expect(
      (await requireHrAction({ freshWithin: sensitiveChangeFreshSeconds, now })).capabilities,
    ).toBe(hrCapabilities);
    hrAt(sensitiveChangeFreshSeconds + 1);
    const { response, capabilities: none } = await requireHrAction({
      freshWithin: sensitiveChangeFreshSeconds,
      returnTo: "/admin/people",
      now,
    });
    expect(none).toBeUndefined();
    expect(response!.status).toBe(403);
    expect(await response!.json()).toEqual({
      error: "reauthenticate",
      to: "/auth/two-factor?reason=fresh&returnTo=%2Fadmin%2Fpeople",
    });
  });

  it("asks for no fresh code without freshWithin", async () => {
    hrAt(sensitiveChangeFreshSeconds * 10);
    expect((await requireHrAction({ now })).capabilities).toBe(hrCapabilities);
  });
});

describe("enrolmentContext", () => {
  /** The request's client, its getUser counted; the context makes it through createClient. */
  const countedClient = (userError?: unknown) => {
    const made = authClient(userError);
    const getUser = vi.fn(made.auth.getUser);
    client = { auth: { ...made.auth, getUser } };
    return getUser;
  };

  it("reads the session and the records afresh on every call, never cached", async () => {
    const getUser = countedClient();
    resolveCapabilities.mockResolvedValue(pending("enrol"));
    expect((await enrolmentContext()).viewer).toMatchObject({ reason: "enrol" });
    resolveCapabilities.mockResolvedValue(pending("reset-needed"));
    expect((await enrolmentContext()).viewer).toMatchObject({ reason: "reset-needed" });
    expect(getUser).toHaveBeenCalledTimes(2);
    expect(resolveCapabilities).toHaveBeenCalledTimes(2);
  });

  it("has no session and no viewer when signed out", async () => {
    client = { auth: { getUser: async () => ({ data: { user: null }, error: null }) } };
    expect(await enrolmentContext()).toEqual({ session: null, viewer: null });
    expect(resolveCapabilities).not.toHaveBeenCalled();
  });

  it.each([
    [
      "the records cannot be read",
      () => resolveCapabilities.mockRejectedValue(new DataUnavailable()),
    ],
    [
      "the Auth server cannot be reached",
      () => countedClient(new AuthRetryableFetchError("fetch failed", 0)),
    ],
  ])("gives no session, and an unavailable viewer, when %s", async (_, outage) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    outage();
    const { session, viewer } = await enrolmentContext();
    expect(session).toBeNull();
    expect(viewer).toMatchObject({ refusal: "unavailable" });
  });

  it("gives a refused member's verified session with the refusal, for the gate to decide", async () => {
    resolveCapabilities.mockResolvedValue(
      Object.freeze({ ...pending("reset-needed"), awaitingConfirmation: true }),
    );
    const pendingContext = await enrolmentContext();
    expect(pendingContext.session).toMatchObject({ authUserId: userId });
    expect(pendingContext.viewer).toMatchObject({
      refusal: "second-factor",
      reason: "reset-needed",
      awaitingConfirmation: true,
    });

    resolveCapabilities.mockRejectedValue(new AccessDenied("disabled"));
    const disabled = await enrolmentContext();
    expect(disabled.session).toMatchObject({ authUserId: userId });
    expect(disabled.viewer).toMatchObject({ refusal: "disabled", membership: null });
  });

  it("gives a member with access their session and access", async () => {
    resolveCapabilities.mockResolvedValue(capabilities);
    const { session, viewer } = await enrolmentContext();
    expect(session).toMatchObject({ authUserId: userId });
    expect(viewer).toMatchObject({
      refusal: null,
      membership: { role: "manager", status: "active" },
    });
  });
});

describe("secondFactorStatus", () => {
  it("carries an authenticator waiting on an operator, as wording", async () => {
    resolveCapabilities.mockResolvedValue(
      Object.freeze({ ...pending("reset-needed"), awaitingConfirmation: true }),
    );
    expect(await secondFactorStatus(await viewerFor(authClient() as never))).toMatchObject({
      state: "reset-needed",
      awaitingConfirmation: true,
    });
  });

  it("carries a reset's password expiry, and nothing else does", async () => {
    const passwordExpiry = Object.freeze({ expiresAt: new Date(1_800_086_400_000) });
    resolveCapabilities.mockResolvedValue(
      Object.freeze({ authUserId: userId, state: "enrol", registryEntry: "reset", passwordExpiry }),
    );
    const viewer = await viewerFor(authClient() as never);
    expect(viewer).toMatchObject({ reason: "enrol", registryEntry: "reset", passwordExpiry });
    expect(await secondFactorStatus(viewer)).toMatchObject({ state: "enrol", passwordExpiry });
    resolveCapabilities.mockResolvedValue(pending("enrol"));
    expect(await viewerFor(authClient() as never)).not.toHaveProperty("passwordExpiry");
  });

  it("is the pending state for HR below the rule, with the session's assurance", async () => {
    resolveCapabilities.mockResolvedValue(pending("challenge"));
    expect(await secondFactorStatus(await viewerFor(authClient() as never))).toEqual({
      state: "challenge",
      isHr: true,
      registryEntry: "trusted",
      awaitingConfirmation: false,
      ...aal1Assurance,
    });
  });

  it("is ok for a member with capabilities", async () => {
    resolveCapabilities.mockResolvedValue(capabilities);
    expect(await secondFactorStatus(await viewerFor(authClient() as never))).toEqual({
      state: "ok",
      isHr: false,
      ...aal1Assurance,
    });
  });

  it.each([
    ["no session", null],
    ["a refused account", { userId, email: "", membership: null, refusal: "disabled" }],
  ])("is null for %s", async (_case, viewer) => {
    expect(await secondFactorStatus(viewer as never)).toBeNull();
  });

  it("sends a page to the unavailable page during an outage", async () => {
    resolveCapabilities.mockRejectedValue(new DataUnavailable());
    await expect(requireEmployeeAccess()).rejects.toMatchObject({
      digest: expect.stringContaining("/unavailable"),
    });
  });
});

describe("the fresh proof", () => {
  const now = 1_800_000_000;
  const hrCaps = { role: "hr", managesPeople: true, authUserId: userId } as never;
  issued.add(hrCaps);
  const otherCaps = {
    role: "hr",
    managesPeople: true,
    authUserId: "00000000-0000-4000-8000-0000000000e2",
  } as never;
  issued.add(otherCaps);

  /** An HR session at aal2 whose newest code is `age` seconds old, with `caps`. */
  const hrAt = (age: number, caps: never = hrCaps) => {
    client = authClient(undefined, {
      aal: "aal2",
      amr: [{ method: "totp", timestamp: now - age }],
      factors: [
        { id: "f0000000-0000-4000-8000-000000000001", factor_type: "totp", status: "verified" },
      ],
    });
    resolveCapabilities.mockResolvedValue(caps);
  };

  it("is made only when a fresh code was asked for and met, carrying the account and its time", async () => {
    hrAt(30);
    expect((await requireHrAction({ now })).proof).toBeUndefined();
    const { proof } = await requireHrAction({ freshWithin: 300, now });
    expect(proof).toEqual({ authUserId: userId, at: now - 30, returnTo: "/admin/inbox" });
    expect(Object.isFrozen(proof)).toBe(true);
    hrAt(301);
    const stale = await requireHrAction({ freshWithin: 300, now });
    expect(stale.proof).toBeUndefined();
    expect(stale.response!.status).toBe(403);
  });

  it("passes for the same account within the change's own window", async () => {
    hrAt(30);
    const { proof } = await requireHrAction({ freshWithin: 300, now });
    expect(() => assertFreshProof(proof!, hrCaps, 60, now)).not.toThrow();
    expect(() => assertFreshProof(proof!, hrCaps, 60, now + 31)).toThrow(TypeError);
    expect(() => assertFreshProof(proof!, hrCaps, 300, now + 31)).not.toThrow();
  });

  it("names a code that ran out after the session's check, with the page to return to", async () => {
    hrAt(30);
    const { proof } = await requireHrAction({ freshWithin: 300, returnTo: "/admin/faq/new", now });
    const ranOut = (() => {
      try {
        assertFreshProof(proof!, hrCaps, 300, now + 271);
      } catch (error) {
        return error;
      }
    })();
    expect(ranOut).toBeInstanceOf(FreshProofExpired);
    expect(ranOut).toBeInstanceOf(TypeError);
    expect((ranOut as FreshProofExpired).returnTo).toBe("/admin/faq/new");
    // Anything else wrong with a proof is not an expired code.
    const lookAlike = Object.freeze({ authUserId: userId, at: now - 10, returnTo: "/" }) as never;
    for (const refused of [
      () => assertFreshProof(lookAlike, hrCaps, 300, now),
      () => assertFreshProof(proof!, otherCaps, 300, now),
    ]) {
      expect(refused).toThrow(TypeError);
      expect(refused).not.toThrow(FreshProofExpired);
    }
  });

  it("refuses a look-alike and another account's proof, and asserts the capabilities", async () => {
    hrAt(10);
    const { proof } = await requireHrAction({ freshWithin: 300, now });
    const lookAlike = Object.freeze({ authUserId: userId, at: now - 10 }) as never;
    expect(() => assertFreshProof(lookAlike, hrCaps, 300, now)).toThrow(/fresh proof/);
    expect(() => assertFreshProof(undefined as never, hrCaps, 300, now)).toThrow(TypeError);
    expect(() => assertFreshProof(proof!, otherCaps, 300, now)).toThrow(/another account/);
    // The capabilities are asserted too; the policy module's own tests cover a forged object.
    assertFreshProof(proof!, hrCaps, 300, now);
    expect(assertCapabilities).toHaveBeenCalledWith(hrCaps);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
