import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import {
  AuthApiError,
  AuthRetryableFetchError,
  AuthSessionMissingError,
  type JwtPayload,
  type User,
} from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";

// The module is server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

const {
  assertSessionRegistryDescriptor,
  assertVerifiedSession,
  verifySession,
  createVerifiedSessionForTests,
} = await import("./verified-session");

const userId = "00000000-0000-4000-8000-0000000000c1";

function verifiedUser(overrides: Partial<User> = {}): User {
  return {
    id: userId,
    email: "pat.lee@example.com",
    factors: [
      { id: "factor-verified", status: "verified", factor_type: "totp" },
      { id: "factor-pending", status: "unverified", factor_type: "totp" },
      // Carried with its type, so the HR rule sees it; only TOTP ids go to verifiedFactorIds.
      { id: "factor-phone", status: "verified", factor_type: "phone" },
    ],
    ...overrides,
  } as unknown as User;
}

function claimsFor(overrides: Partial<JwtPayload> = {}): JwtPayload {
  return {
    sub: userId,
    aal: "aal2",
    iat: 1_800_000_000,
    session_id: "00000000-0000-4000-8000-0000000000d1",
    amr: [
      { method: "password", timestamp: 1_799_999_990 },
      { method: "totp", timestamp: 1_800_000_000 },
    ],
    ...overrides,
  } as JwtPayload;
}

/** A client whose Auth server answers with this user and these claims. */
function clientWith(user: User | null, claims: JwtPayload | null) {
  return {
    auth: {
      getUser: async () => ({ data: { user }, error: null }),
      getClaims: async () => ({
        data: claims ? { claims } : null,
        error: claims ? null : { message: "no claims" },
      }),
    },
  } as never;
}

describe("a verified session", () => {
  it("carries the identity and the assurance fields from the user and the claims", async () => {
    const session = await verifySession(clientWith(verifiedUser(), claimsFor()));
    expect(session).toEqual({
      authUserId: userId,
      email: "pat.lee@example.com",
      aal: "aal2",
      verifiedFactors: [
        { id: "factor-verified", type: "totp" },
        { id: "factor-phone", type: "phone" },
      ],
      verifiedFactorIds: ["factor-verified"],
      issuedAt: 1_800_000_000,
      sessionId: "00000000-0000-4000-8000-0000000000d1",
      amr: [
        { method: "password", timestamp: 1_799_999_990 },
        { method: "totp", timestamp: 1_800_000_000 },
      ],
    });
    expect(Object.isFrozen(session)).toBe(true);
    expect(Object.isFrozen(session!.verifiedFactorIds)).toBe(true);
    expect(Object.isFrozen(session!.verifiedFactors)).toBe(true);
    expect(Object.isFrozen(session!.verifiedFactors[0])).toBe(true);
    expect(Object.isFrozen(session!.amr[0])).toBe(true);
  });

  it("reads aal1 when the claims carry no aal, and amr given as plain method names", async () => {
    const session = await verifySession(
      clientWith(
        verifiedUser({ factors: undefined }),
        claimsFor({ aal: undefined as never, amr: ["password"] }),
      ),
    );
    expect(session).toMatchObject({
      aal: "aal1",
      verifiedFactors: [],
      verifiedFactorIds: [],
      amr: [{ method: "password" }],
    });
  });

  it("is not made without a signed-in user", async () => {
    expect(await verifySession(clientWith(null, claimsFor()))).toBeNull();
    const missing = {
      auth: {
        getUser: async () => ({ data: { user: null }, error: new AuthSessionMissingError() }),
      },
    };
    expect(await verifySession(missing as never)).toBeNull();
  });

  it.each([
    ["a rate limit", 429],
    ["a server error", 500],
  ])(
    "throws on %s, rather than reading as signed out (A's T6b2b note 1)",
    async (_case, status) => {
      const failing = {
        auth: {
          getUser: async () => ({
            data: { user: null },
            error: new AuthApiError("trouble", status, "unexpected_failure"),
          }),
        },
      };
      await expect(verifySession(failing as never)).rejects.toThrow(/could not verify/);
    },
  );

  it("reads a rejected session as signed out", async () => {
    const rejected = {
      auth: {
        getUser: async () => ({
          data: { user: null },
          error: new AuthApiError("invalid JWT", 401, "bad_jwt"),
        }),
      },
    };
    expect(await verifySession(rejected as never)).toBeNull();
  });

  it("throws, rather than reading as signed out, when the Auth server cannot be reached", async () => {
    const outage = {
      auth: {
        getUser: async () => ({
          data: { user: null },
          error: new AuthRetryableFetchError("fetch failed", 0),
        }),
      },
    };
    await expect(verifySession(outage as never)).rejects.toThrow(/could not verify/);
  });

  it("is refused when the claims are missing or belong to another account", async () => {
    await expect(verifySession(clientWith(verifiedUser(), null))).rejects.toThrow(/do not belong/);
    await expect(
      verifySession(
        clientWith(verifiedUser(), claimsFor({ sub: "00000000-0000-4000-8000-0000000000c2" })),
      ),
    ).rejects.toThrow(/do not belong/);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, "soon"])(
    "is refused when the issue time is %s (Hunter T6b2 L1)",
    async (iat) => {
      await expect(
        verifySession(clientWith(verifiedUser(), claimsFor({ iat: iat as never }))),
      ).rejects.toThrow(/issue time/);
    },
  );

  it.each([undefined, ""])("is refused when the session id is %o", async (sessionId) => {
    await expect(
      verifySession(clientWith(verifiedUser(), claimsFor({ session_id: sessionId as never }))),
    ).rejects.toThrow(/session id/);
  });

  it("is checked by issue, not by shape: copies and look-alikes are refused", async () => {
    const session = await verifySession(clientWith(verifiedUser(), claimsFor()));
    expect(() => assertVerifiedSession(session)).not.toThrow();
    expect(() => assertVerifiedSession({ ...session })).toThrow(TypeError);
    expect(() => assertVerifiedSession(Object.freeze({ ...session }))).toThrow(TypeError);
    expect(() => assertVerifiedSession(null)).toThrow(TypeError);
    expect(() => assertVerifiedSession(userId)).toThrow(TypeError);
  });
});

describe("the session registry", () => {
  const key = Symbol.for(["hr-operations-platform", "verified-sessions"].join("."));

  it("is defined once, locked against replacement and deletion", () => {
    expect(Object.getOwnPropertyDescriptor(globalThis, key)).toMatchObject({
      writable: false,
      configurable: false,
    });
  });

  it("refuses to start on an unlocked or fake registry", () => {
    expect(() =>
      assertSessionRegistryDescriptor({
        value: new WeakSet(),
        writable: true,
        configurable: false,
      }),
    ).toThrow(/not locked/);
    expect(() =>
      assertSessionRegistryDescriptor({
        value: { has: () => true },
        writable: false,
        configurable: false,
      }),
    ).toThrow(/not a WeakSet/);
  });
});

describe("the test builder", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("builds a session under the test runner", () => {
    const session = createVerifiedSessionForTests({ authUserId: userId });
    const withFactors = createVerifiedSessionForTests({
      authUserId: userId,
      aal: "aal2",
      verifiedFactors: [
        { id: "t1", type: "totp" },
        { id: "p1", type: "phone" },
      ],
    });
    // The TOTP ids are derived, never given (C's T10a1 note 5).
    expect(withFactors.verifiedFactorIds).toEqual(["t1"]);
    expect(withFactors.aal).toBe("aal2");
    expect(() => assertVerifiedSession(session)).not.toThrow();
  });

  it("refuses outside the test runner", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => createVerifiedSessionForTests({ authUserId: userId })).toThrow(/test runner/);
  });

  it("refuses without VITEST, even with NODE_ENV test (Hunter T6b2 L3)", () => {
    vi.stubEnv("VITEST", "");
    expect(() => createVerifiedSessionForTests({ authUserId: userId })).toThrow(/test runner/);
  });

  it("refuses inside a Next.js server, even under the test runner", () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    expect(() => createVerifiedSessionForTests({ authUserId: userId })).toThrow(/test runner/);
  });
});

const root = process.cwd();

/** Application files: everything in src and scripts except tests. */
function applicationFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : applicationFiles(path);
    return /\.(ts|tsx|mts|js|mjs|cjs)$/.test(entry.name) && !/\.test\./.test(entry.name)
      ? [relative(root, path).split(sep).join("/")]
      : [];
  });
}

const sources = new Map(
  ["src", "scripts"]
    .flatMap((directory) => applicationFiles(join(root, directory)))
    .map((file) => [file, readFileSync(join(root, file), "utf8")]),
);

/** Comments may name these in prose; only code counts. */
const withoutComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/** The files among `files` whose code matches `pattern` and that are not in `allowed`. */
function unexpected(
  pattern: RegExp,
  allowed: readonly string[],
  files: ReadonlyMap<string, string>,
) {
  return [...files]
    .filter(([path, text]) => pattern.test(withoutComments(text)) && !allowed.includes(path))
    .map(([path]) => path);
}

const builder = /\bverifySession\b/;
const registry = new RegExp(["hr-operations-platform", "verified-sessions"].join("\\."));
// Any mention, so an aliased import or a destructured one is caught too (Hunter T6b2 M2).
const resolver = /\bresolveCapabilities\b/;
const testBuilder = /\bcreateVerifiedSessionForTests\b/;

const definer = "src/lib/auth/verified-session.ts";
const session = "src/lib/auth/session.ts";
const policy = "src/lib/data/internal/policy.ts";

describe("who may build and use a verified session", () => {
  it("is built by session.ts alone, and only verified-session.ts names the registry", () => {
    expect(unexpected(builder, [definer, session], sources)).toEqual([]);
    expect(unexpected(registry, [definer], sources)).toEqual([]);
  });

  it("is resolved into capabilities by session.ts alone", () => {
    expect(unexpected(resolver, [policy, session], sources)).toEqual([]);
  });

  it("is built for tests in test files alone", () => {
    expect(unexpected(testBuilder, [definer], sources)).toEqual([]);
  });

  it("would catch another file doing any of these (fixture)", () => {
    const fixture = new Map([
      ["src/app/example/route.ts", "await verifySession(client);"],
      [
        "src/app/other/page.tsx",
        // Assembled, so the data boundary scan does not read this fixture as a real import.
        ['import { resolveCapabilities as resolve } from "@/lib/', 'data/internal/policy";'].join(
          "",
        ),
      ],
      ["src/lib/example.ts", "createVerifiedSessionForTests({ authUserId });"],
      [
        "src/lib/forged.ts",
        `Symbol.for("${["hr-operations-platform", "verified-sessions"].join(".")}")`,
      ],
      [session, "await verifySession(client); resolveCapabilities(verified);"],
    ]);
    expect(unexpected(builder, [definer, session], fixture)).toEqual(["src/app/example/route.ts"]);
    expect(unexpected(resolver, [policy, session], fixture)).toEqual(["src/app/other/page.tsx"]);
    expect(unexpected(testBuilder, [definer], fixture)).toEqual(["src/lib/example.ts"]);
    expect(unexpected(registry, [definer], fixture)).toEqual(["src/lib/forged.ts"]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
