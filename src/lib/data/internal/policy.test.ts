import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// The policy module is server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

const { actingUserFor } = await import("../access/acting-user");
const { createVerifiedSessionForTests } = await import("@/lib/auth/verified-session");
const {
  assertRegistryDescriptor,
  audienceOf,
  isCapabilities,
  resolveCapabilities,
  AccessDenied,
  DataUnavailable,
} = await import("./policy");
type Capabilities = import("./policy").Capabilities;

const root = process.cwd();

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [relative(root, path).split(sep).join("/")]
      : [];
  });
}

/** Comments may name actingUser() in prose; only code counts. */
const withoutComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

/**
 * Every code reference to actingUser, however it is reached: a direct or namespace call, an aliased
 * or destructured import, a dynamic import or require, or a quoted property name. actingUserFor,
 * the ActingUser type and actingUserBrand are other names and do not count.
 */
const actingUserReferences = (source: string) =>
  [...withoutComments(source).matchAll(/\bactingUser\b|["'`]actingUser["'`]/g)].length;

/** Static imports and re-exports, dynamic import() and require() of the people service module. */
const peopleServiceLoads = (source: string) =>
  [
    ...withoutComments(source).matchAll(
      /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["'`][^"'`]*privileged\/people-service(?:\.ts)?["'`]/g,
    ),
  ].length;

const applicationFiles = () => sourceFiles(join(root, "src"));
const read = (file: string) => readFileSync(join(root, file), "utf8");

describe("the acting user for the people service", () => {
  it.each([
    ["a direct call", "const user = actingUser({ userId });"],
    ["a namespace call", "const user = svc.actingUser({ userId });"],
    ["an aliased import", 'import { actingUser as make } from "./people-service";'],
    ["a destructured dynamic import", 'const { actingUser: make } = await import("./p");'],
    [
      "a property of a dynamic import",
      'const make = (await import("./people-service")).actingUser;',
    ],
    ["a property of require", 'const make = require("./people-service").actingUser;'],
    ["a quoted property name", 'const make = service["actingUser"];'],
  ])("recognises %s", (_case, source) => {
    expect(actingUserReferences(source)).toBeGreaterThan(0);
  });

  it.each([
    ["actingUserFor", "const user = actingUserFor(caps);"],
    ["the ActingUser type", "type T = ActingUser;"],
    ["the brand", "declare const actingUserBrand: unique symbol;"],
    ["a comment", "/** Only actingUser() makes one. */"],
  ])("does not count %s", (_case, source) => {
    expect(actingUserReferences(source)).toBe(0);
  });

  it.each([
    'import { createPeopleService } from "./privileged/people-service";',
    'export * from "../internal/privileged/people-service.ts";',
    'const service = await import("@/lib/data/internal/privileged/people-service");',
    "const service = require(`./privileged/people-service`);",
  ])("recognises a load of the people service module: %s", (source) => {
    expect(peopleServiceLoads(source)).toBe(1);
  });

  it("is named only where it is defined and in the policy module", () => {
    const naming = applicationFiles().filter((file) => actingUserReferences(read(file)) > 0);
    expect(naming).toEqual([
      "src/lib/data/access/acting-user.ts",
      "src/lib/data/internal/privileged/people-service.ts",
    ]);
    // The definition only: the people service never builds an acting user itself.
    expect(actingUserReferences(read("src/lib/data/internal/privileged/people-service.ts"))).toBe(
      1,
    );
  });

  it("keeps the policy module off the privileged write path (Hunter T5a L5)", () => {
    const source = withoutComments(read("src/lib/data/internal/policy.ts"));
    expect(source).not.toMatch(/["'`][^"'`]*privileged\//);
  });

  it("comes from a module that only the access modules load", () => {
    const loaders = applicationFiles().filter((file) => peopleServiceLoads(read(file)) > 0);
    expect(loaders.filter((file) => !file.startsWith("src/lib/data/access/"))).toEqual([]);
  });

  /**
   * The pages and routes that could reach an acting user without actingUserFor, which asserts
   * resolved capabilities: a pending second factor is never resolved, so an HR member at aal1 can
   * never act (B's T10a1c note 1).
   */
  const appPathsAroundActingUserFor = (files: Record<string, string>) =>
    Object.entries(files)
      .filter(([file]) => file.startsWith("src/app/"))
      .filter(([, source]) => peopleServiceLoads(source) > 0 || actingUserReferences(source) > 0)
      .map(([file]) => file);

  it("is reached from pages and routes only through actingUserFor", () => {
    const app = Object.fromEntries(
      applicationFiles()
        .filter((file) => file.startsWith("src/app/"))
        .map((file) => [file, read(file)]),
    );
    expect(Object.keys(app).length).toBeGreaterThan(0);
    expect(appPathsAroundActingUserFor(app)).toEqual([]);
  });

  it("catches a route that goes around actingUserFor (fixture)", () => {
    expect(
      appPathsAroundActingUserFor({
        "src/app/api/admin/act/route.ts":
          'const { actingUser } = await import("@/lib/data/internal/privileged/people-service");',
        "src/app/api/admin/named/route.ts": "const user = service.actingUser({ userId });",
        "src/app/api/admin/allowed/route.ts":
          'import { actingUserFor } from "@/lib/data/access/acting-user";',
        "src/lib/elsewhere.ts": "const user = actingUser({ userId });",
      }),
    ).toEqual(["src/app/api/admin/act/route.ts", "src/app/api/admin/named/route.ts"]);
  });
});

describe("capabilities", () => {
  it("cannot be written by hand outside the policy module", () => {
    // @ts-expect-error: the brand is not exported, so a plain object is not Capabilities.
    const forged: Capabilities = {
      authUserId: "00000000-0000-4000-8000-000000000001",
      personId: "000000000000000000000001",
      role: "hr",
      permissions: ["people.manage"],
      isHr: true,
      managesPeople: true,
      departmentId: "d",
      locationId: "l",
      directReportIds: async () => [],
    };
    expect(forged.role).toBe("hr");
  });

  it.each([undefined, "", "not-an-id", "00000000-0000-4000-8000-00000000000G", { $ne: null }])(
    "refuses an identity that is not an account id: %o",
    async (id) => {
      await expect(
        resolveCapabilities(createVerifiedSessionForTests({ authUserId: id as never })),
      ).rejects.toBeInstanceOf(AccessDenied);
    },
  );

  it("refuse anything but a verified session, however it is shaped", async () => {
    const lookalike = Object.freeze({ authUserId: "00000000-0000-4000-8000-000000000001" });
    await expect(resolveCapabilities(lookalike as never)).rejects.toThrow(TypeError);
    await expect(
      resolveCapabilities("00000000-0000-4000-8000-000000000001" as never),
    ).rejects.toThrow(TypeError);
  });

  it("are refused at runtime unless resolved here, even when frozen", () => {
    const forged = Object.freeze({ departmentId: "d1", locationId: "l1" }) as Capabilities;
    expect(() => audienceOf(forged)).toThrow(/Resolved capabilities/);
    expect(() => actingUserFor(forged)).toThrow(/Resolved capabilities/);
    expect(isCapabilities(forged)).toBe(false);
  });

  it("are told apart from a pending second factor and from look-alikes", () => {
    const authUserId = "00000000-0000-4000-8000-000000000001";
    const pending = Object.freeze({ authUserId, state: "challenge" });
    const lookalike = Object.freeze({ authUserId, role: "hr", isHr: true, state: "ok" });
    for (const value of [pending, lookalike, null, undefined, authUserId, {}]) {
      expect(isCapabilities(value)).toBe(false);
    }
    expect(() => actingUserFor(pending as never)).toThrow(/Resolved capabilities/);
  });
});

describe("when the database settings are missing or refused", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["missing", {}],
    [
      "a remote host without TLS",
      { MONGODB_URL: "mongodb://db.example.com/", MONGODB_DATABASE: "hr" },
    ],
  ])("refuses access as unavailable when they are %s", async (_case, env) => {
    vi.stubEnv("MONGODB_URL", (env as Record<string, string>).MONGODB_URL ?? "");
    vi.stubEnv("MONGODB_DATABASE", (env as Record<string, string>).MONGODB_DATABASE ?? "");
    await expect(
      resolveCapabilities(
        createVerifiedSessionForTests({ authUserId: "00000000-0000-4000-8000-000000000001" }),
      ),
    ).rejects.toBeInstanceOf(DataUnavailable);
  });
});

describe("capabilities across module copies (Hunter T5a L4)", () => {
  const userId = "00000000-0000-4000-8000-0000000000aa";
  const fakeDatabase = {
    collection: (name: string) => ({
      findOne: async () =>
        name === "memberships"
          ? { _id: userId, personId: "p1", role: "employee", status: "active", permissions: [] }
          : { _id: "p1", departmentId: "d1", locationId: "l1", employmentStatus: "active" },
    }),
  };

  async function freshCopy() {
    vi.resetModules();
    vi.doMock("server-only", () => ({}));
    vi.doMock("./client", () => ({ getDatabase: () => fakeDatabase }));
    return import("./policy");
  }

  afterEach(() => {
    vi.doUnmock("./client");
    vi.resetModules();
  });

  it("are accepted by another copy of the policy module, as in another Next.js layer", async () => {
    const routeHandlerCopy = await freshCopy();
    const serverComponentCopy = await freshCopy();
    expect(serverComponentCopy).not.toBe(routeHandlerCopy);

    // The session, too, is accepted across copies: both registries are one per process.
    const caps = await routeHandlerCopy.resolveCapabilities(
      createVerifiedSessionForTests({ authUserId: userId }),
    );
    expect(serverComponentCopy.isCapabilities(caps)).toBe(true);
    expect(serverComponentCopy.audienceOf(caps as Capabilities)).toEqual({
      departmentId: "d1",
      locationId: "l1",
    });
  });

  it("still refuse a hand-made object in every copy", async () => {
    const one = await freshCopy();
    const two = await freshCopy();
    const forged = { authUserId: userId, personId: "p1", role: "employee" } as never;
    expect(() => one.audienceOf(forged)).toThrow();
    expect(() => two.audienceOf(forged)).toThrow();
  });
});

describe("the capabilities registry key (C's T5b2 finding)", () => {
  // Symbol.for keys are global, so whoever names this key can add a forged object to the
  // registry. Only the policy module may name it.
  const registryKey = ["hr-operations-platform", "capabilities"].join(".");
  const namesKey = (source: string) => source.includes(registryKey);

  it("is named by no file but the policy module", () => {
    const naming = ["src", "scripts", "tests"]
      .flatMap((directory) => {
        try {
          return allSourceFiles(join(root, directory));
        } catch {
          return [];
        }
      })
      .filter((file) => namesKey(readFileSync(join(root, file), "utf8")));
    expect(naming).toEqual(["src/lib/data/internal/policy.ts"]);
  });

  it("would catch another file naming it (fixture)", () => {
    expect(namesKey(`globalThis[Symbol.for("${registryKey}")].add(forged);`)).toBe(true);
    expect(namesKey('Symbol.for("hr-operations-platform.other")')).toBe(false);
  });
});

function allSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : allSourceFiles(path);
    return /\.(ts|tsx|mts|js|mjs|cjs)$/.test(entry.name)
      ? [relative(root, path).split(sep).join("/")]
      : [];
  });
}

describe("the capabilities registry (Hunter T5b2 M1)", () => {
  const key = Symbol.for(["hr-operations-platform", "capabilities"].join("."));
  const store = globalThis as unknown as Record<symbol, WeakSet<object>>;
  const forged = { authUserId: "00000000-0000-4000-8000-000000000001" } as never;

  it("is defined once, locked against replacement and deletion", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    expect(descriptor).toMatchObject({ writable: false, configurable: false });
    expect(Reflect.set(globalThis, key, new WeakSet([forged]))).toBe(false);
    expect(Reflect.deleteProperty(globalThis, key)).toBe(false);
    expect(() => audienceOf(forged)).toThrow();
  });

  it("ignores a planted own has() on the registry, using the method captured at load", () => {
    const registry = store[key];
    Object.defineProperty(registry, "has", { value: () => true, configurable: true });
    try {
      expect(() => audienceOf(forged)).toThrow();
    } finally {
      delete (registry as unknown as Record<string, unknown>).has;
    }
  });

  it.each([
    [
      "a preset object with a fake has()",
      { value: { has: () => true }, writable: false, configurable: false },
    ],
    ["a preset Set", { value: new Set(), writable: false, configurable: false }],
    ["a writable WeakSet", { value: new WeakSet(), writable: true, configurable: false }],
    ["a configurable WeakSet", { value: new WeakSet(), writable: false, configurable: true }],
    ["a getter", { get: () => new WeakSet(), configurable: false }],
  ])("refuses to start over %s", (_case, descriptor) => {
    expect(() => assertRegistryDescriptor(descriptor as PropertyDescriptor)).toThrow(
      /refusing to start/,
    );
  });

  it("accepts a locked real WeakSet", () => {
    expect(() =>
      assertRegistryDescriptor({ value: new WeakSet(), writable: false, configurable: false }),
    ).not.toThrow();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
