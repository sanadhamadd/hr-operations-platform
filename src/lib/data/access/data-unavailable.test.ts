import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// The access modules are server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

/** What getDatabase does in each test: the real one, or a stand-in. */
const database = vi.hoisted(() => ({ stub: undefined as (() => unknown) | undefined }));
vi.mock("../internal/client", async (importOriginal) => {
  const real = await importOriginal<typeof import("../internal/client")>();
  return { getDatabase: () => (database.stub ? database.stub() : real.getDatabase()) };
});
// The capabilities check is the policy module's; these tests are about the reads behind it.
vi.mock("../internal/policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../internal/policy")>()),
  assertCapabilities: () => {},
}));

const { DataUnavailable } = await import("../internal/policy");
const { listHistory } = await import("./audit");
const { listDepartments, listLocations } = await import("./org");
const { getMembership, getPerson, getPersonAccount, listDirectory, listMyTeam, listReports } =
  await import("./people");
const { readTimeLimitMs } = await import("./read-limits");

const personId = "64b7f0c2a1b2c3d4e5f60718";
const hr = {
  isHr: true,
  personId,
  role: "hr",
  directReportIds: async () => [personId],
} as never;

/** Every access function that reads, each called as an HR member so it reaches its query. */
const reads: [string, () => Promise<unknown>][] = [
  ["getPerson", () => getPerson(hr, personId)],
  ["listDirectory", () => listDirectory(hr)],
  ["listMyTeam", () => listMyTeam(hr)],
  ["listReports", () => listReports(hr, personId)],
  ["getPersonAccount", () => getPersonAccount(hr, personId)],
  ["getMembership", () => getMembership(hr, personId)],
  ["listDepartments", () => listDepartments(hr)],
  ["listLocations", () => listLocations(hr)],
  ["listHistory", () => listHistory(hr, [{ type: "person", id: personId }])],
];

afterEach(() => {
  database.stub = undefined;
  vi.unstubAllEnvs();
});

describe("every access read, when the database settings are missing or refused", () => {
  it.each([
    ["missing", { MONGODB_URL: "", MONGODB_DATABASE: "" }],
    [
      "next to the provisioner's URL, which the application refuses",
      {
        MONGODB_URL: "mongodb://hr-app:p@127.0.0.1:27017/",
        MONGODB_DATABASE: "hr",
        MONGODB_PROVISIONER_URL: "mongodb://hr-provisioner:p@127.0.0.1:27017/",
      },
    ],
  ])("is DataUnavailable when they are %s, never a raw error", async (_case, env) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    for (const [name, read] of reads) {
      await expect(read(), name).rejects.toBeInstanceOf(DataUnavailable);
    }
  });
});

describe("a read reported as unavailable", () => {
  it("logs the error's name alone, never its message", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    database.stub = () => {
      throw Object.assign(new Error("mongodb://hr-app:secret@db.internal refused"), {
        name: "MongoServerSelectionError",
      });
    };
    await expect(listDirectory(hr)).rejects.toBeInstanceOf(DataUnavailable);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("MongoServerSelectionError");
    expect(logged).not.toContain("secret");
    expect(logged).not.toContain("db.internal");
    warn.mockRestore();
  });
});

describe("every access read, when a query runs past its time limit", () => {
  it("is DataUnavailable on MaxTimeMSExpired (code 50)", async () => {
    const expired = Object.assign(new Error("operation exceeded time limit"), {
      code: 50,
      codeName: "MaxTimeMSExpired",
    });
    const cursor = { toArray: async () => Promise.reject(expired) };
    database.stub = () => ({
      collection: () => ({
        find: () => cursor,
        findOne: async () => Promise.reject(expired),
      }),
    });
    for (const [name, read] of reads) {
      await expect(read(), name).rejects.toBeInstanceOf(DataUnavailable);
    }
  });
});

const accessFiles = ["people.ts", "org.ts", "audit.ts"];
const readCall = /\.(find|findOne|countDocuments|aggregate)\(/g;

/** The argument text of each read call in `source`, up to its closing parenthesis. */
function readCalls(source: string): string[] {
  const calls: string[] = [];
  for (const match of source.matchAll(readCall)) {
    let depth = 0;
    let index = match.index! + match[0].length - 1;
    for (; index < source.length; index += 1) {
      if (source[index] === "(") depth += 1;
      if (source[index] === ")" && --depth === 0) break;
    }
    calls.push(source.slice(match.index!, index + 1));
  }
  return calls;
}

describe("the access reads' time limits", () => {
  it("pass maxTimeMS on every query in the access modules", () => {
    for (const file of accessFiles) {
      const source = readFileSync(join(process.cwd(), "src/lib/data/access", file), "utf8");
      const calls = readCalls(source);
      expect(calls.length, file).toBeGreaterThan(0);
      for (const call of calls) expect(call, file).toContain("maxTimeMS: readTimeLimitMs");
    }
  });

  it("would catch a query without one (fixture)", () => {
    const calls = readCalls(
      "db.find({ a: 1 }, { limit: 5, maxTimeMS: readTimeLimitMs }); db.findOne({ b: f(2) });",
    );
    expect(calls.map((call) => call.includes("maxTimeMS"))).toEqual([true, false]);
  });

  it("equal the policy module's own limit", () => {
    const policy = readFileSync(join(process.cwd(), "src/lib/data/internal/policy.ts"), "utf8");
    const value = /const readTimeLimitMs = ([\d_]+);/.exec(policy)?.[1];
    expect(Number(value?.replaceAll("_", ""))).toBe(readTimeLimitMs);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
