import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import type { JwtPayload, User } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";

// The module is server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

const {
  assertSessionRegistryDescriptor,
  assertVerifiedSession,
  createVerifiedSession,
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

describe("a verified session", () => {
  it("carries the identity and the assurance fields from the user and the claims", () => {
    const session = createVerifiedSession({ user: verifiedUser(), claims: claimsFor() });
    expect(session).toEqual({
      authUserId: userId,
      email: "pat.lee@example.com",
      aal: "aal2",
      verifiedFactorIds: ["factor-verified"],
      issuedAt: 1_800_000_000,
      sessionId: "00000000-0000-4000-8000-0000000000d1",
      amr: [
        { method: "password", timestamp: 1_799_999_990 },
        { method: "totp", timestamp: 1_800_000_000 },
      ],
    });
    expect(Object.isFrozen(session)).toBe(true);
    expect(Object.isFrozen(session.verifiedFactorIds)).toBe(true);
    expect(Object.isFrozen(session.amr[0])).toBe(true);
  });

  it("reads aal1 when the claims carry no aal, and amr given as plain method names", () => {
    const session = createVerifiedSession({
      user: verifiedUser({ factors: undefined }),
      claims: claimsFor({ aal: undefined as never, amr: ["password"] }),
    });
    expect(session).toMatchObject({
      aal: "aal1",
      verifiedFactorIds: [],
      amr: [{ method: "password" }],
    });
  });

  it("is refused when the claims belong to another account", () => {
    expect(() =>
      createVerifiedSession({
        user: verifiedUser(),
        claims: claimsFor({ sub: "00000000-0000-4000-8000-0000000000c2" }),
      }),
    ).toThrow(/do not belong/);
  });

  it("is checked by issue, not by shape: copies and look-alikes are refused", () => {
    const session = createVerifiedSession({ user: verifiedUser(), claims: claimsFor() });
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
    expect(() => assertVerifiedSession(session)).not.toThrow();
  });

  it("refuses outside the test runner", () => {
    vi.stubEnv("NODE_ENV", "production");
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

/** The files among `files` matching `pattern` that are not in `allowed`. */
function unexpected(
  pattern: RegExp,
  allowed: readonly string[],
  files: ReadonlyMap<string, string>,
) {
  return [...files]
    .filter(([path, text]) => pattern.test(text) && !allowed.includes(path))
    .map(([path]) => path);
}

const builder = /\bcreateVerifiedSession\b(?!ForTests)/;
const registry = new RegExp(["hr-operations-platform", "verified-sessions"].join("\\."));
const resolver = /\bresolveCapabilities\s*\(/;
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
      ["src/app/example/route.ts", "createVerifiedSession({ user, claims });"],
      ["src/app/other/page.tsx", "await resolveCapabilities(session);"],
      ["src/lib/example.ts", "createVerifiedSessionForTests({ authUserId });"],
      [
        "src/lib/forged.ts",
        `Symbol.for("${["hr-operations-platform", "verified-sessions"].join(".")}")`,
      ],
      [session, "createVerifiedSession({ user, claims }); resolveCapabilities(verified);"],
    ]);
    expect(unexpected(builder, [definer, session], fixture)).toEqual(["src/app/example/route.ts"]);
    expect(unexpected(resolver, [policy, session], fixture)).toEqual(["src/app/other/page.tsx"]);
    expect(unexpected(testBuilder, [definer], fixture)).toEqual(["src/lib/example.ts"]);
    expect(unexpected(registry, [definer], fixture)).toEqual(["src/lib/forged.ts"]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
