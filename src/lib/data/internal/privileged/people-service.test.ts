import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import type { MongoClient } from "mongodb";
import { describe, expect, it, vi } from "vitest";

import {
  actingUser,
  createPeopleService,
  createPeopleServiceWithTestHooks,
  peopleService,
} from "./people-service";
import { parsePersonInput } from "./rules";

// The account operations module is server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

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

// Never used: input checks fail before any database work.
const unusedClient = {
  options: { credentials: { username: "hr-people-admin", source: "unused" } },
} as unknown as MongoClient;
const service = createPeopleService({ client: unusedClient, database: "unused" });
const user = actingUser({ userId: "00000000-0000-4000-8000-000000000001" });
const someId = "64b7f0c2a1b2c3d4e5f60718";

describe("people service input", () => {
  it.each([
    ["an unknown field", { workEmail: "someone@example.com" }],
    ["an attempt to set the actor", { actor: { kind: "cli" } }],
    ["an attempt to set the version", { version: 7 }],
    ["an attempt to set the id", { _id: someId }],
    ["an inherited-only object", Object.create({ jobTitle: "inherited" })],
    ["no changes at all", {}],
    ["a department id that is an operator object", { departmentId: { $ne: null } }],
    ["a department id of the wrong shape", { departmentId: "64B7F0C2A1B2C3D4E5F60718" }],
    ["a start date that is not a date", { startDate: "2026-01-05" }],
    ["an unknown employment status", { employmentStatus: "retired" }],
  ])("refuses %s before touching the database", async (_case, changes) => {
    await expect(service.updatePerson(user, someId, 1, changes as never)).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("refuses an expected version that is not a positive integer", async () => {
    await expect(service.updatePerson(user, someId, 0, { jobTitle: "x" })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("accepts an acting user only from a verified viewer", () => {
    expect(Object.keys(user)).toEqual(["authUserId"]);
    // @ts-expect-error: a plain object is not an ActingUser.
    void service.updatePerson({ authUserId: "x" }, someId, 1, { jobTitle: "x" }).catch(() => {});
    expect(() => actingUser({ userId: "not-an-account-id" })).toThrow();
  });
});

describe("the people admin connection", () => {
  // data:setup writes this value into .env.local for the developer; it never reads it. The
  // shared rules and the provisioner never name it.
  const readers = [
    "src/lib/data/internal/privileged/people-service.ts",
    "src/lib/data/internal/run-setup.ts",
  ];
  const naming = (files: [string, string][]) =>
    files.filter(([, text]) => text.includes("MONGODB_PEOPLE_ADMIN_URL")).map(([path]) => path);

  it("is read by the people service alone", () => {
    const files = sourceFiles(join(root, "src")).map((file): [string, string] => [
      file,
      readFileSync(join(root, file), "utf8"),
    ]);
    expect(naming(files).sort()).toEqual(readers);
  });

  it("would catch another file reading it", () => {
    const found = naming([
      ["src/lib/data/internal/privileged/rules.ts", "export const fail = () => {};"],
      ["src/lib/data/internal/provisioner/provisioner.ts", "env.MONGODB_PEOPLE_ADMIN_URL"],
    ]);
    expect(found.filter((file) => !readers.includes(file))).toEqual([
      "src/lib/data/internal/provisioner/provisioner.ts",
    ]);
  });

  it("refuses to start without its URL, or with a remote URL without TLS", () => {
    expect(() => peopleService({ MONGODB_DATABASE: "hr" })).toThrow(/MONGODB_PEOPLE_ADMIN_URL/);
    expect(() =>
      peopleService({
        MONGODB_PEOPLE_ADMIN_URL: "mongodb://hr-people-admin:secret@db.example.com/",
        MONGODB_DATABASE: "hr",
      }),
    ).toThrow(/TLS/);
  });
});

describe("the people admin check", () => {
  it.each([
    ["another user", { username: "hr-app", source: "unused" }],
    ["the right user of another database", { username: "hr-people-admin", source: "other" }],
    ["no credentials", undefined],
  ])("refuses a client connected as %s, without naming it", (_case, credentials) => {
    const client = { options: { credentials } } as unknown as MongoClient;
    expect(() => createPeopleService({ client, database: "unused" })).toThrow(
      "The people service must connect as the people admin user of its database.",
    );
  });

  it("offers no way to grant people.manage", () => {
    expect(Object.keys(service).sort()).toEqual(
      [
        "createPerson",
        "disable",
        "enable",
        "invite",
        "recordFactorEnrolled",
        "setRole",
        "spendEnrolmentGrant",
        "terminate",
        "transferRoot",
        "updatePerson",
        "usePasswordExpiry",
      ].sort(),
    );
  });
});

describe("concurrency test hooks", () => {
  function allFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return entry.name === "node_modules" ? [] : allFiles(path);
      return /\.(ts|tsx|mts|js|mjs)$/.test(entry.name)
        ? [relative(root, path).split(sep).join("/")]
        : [];
    });
  }

  // Test files may use the hooks; the definition names them; everything else is refused.
  const allowed = (file: string) =>
    file === "src/lib/data/internal/privileged/people-service.ts" ||
    /\.test\.tsx?$/.test(file) ||
    file.startsWith("tests/data/");

  it("are named by no application file", () => {
    const naming = ["src", "tests", "scripts"]
      .flatMap((directory) => {
        try {
          return allFiles(join(root, directory));
        } catch {
          return [];
        }
      })
      .filter((file) =>
        readFileSync(join(root, file), "utf8").includes("createPeopleServiceWithTestHooks"),
      )
      .filter((file) => !allowed(file));
    expect(naming).toEqual([]);
  });

  it("refuse to run outside the test runner", () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(() =>
        createPeopleServiceWithTestHooks({ client: unusedClient, database: "unused" }, {}),
      ).toThrow(/only under the test runner/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("are not accepted by the production factory", () => {
    // @ts-expect-error: createPeopleService takes no test hooks.
    createPeopleService({ client: unusedClient, database: "unused", testHooks: {} });
  });
});

describe("status changes", () => {
  const terminate = { employmentStatus: "terminated", leftOn: new Date("2026-06-30") } as const;

  it.each([
    ["a status without statusChange", terminate, {}],
    ["a leaving date without statusChange", { leftOn: new Date("2026-06-30") }, {}],
    ["statusChange as a bare flag", terminate, { statusChange: true }],
    ["statusChange without where it ends", terminate, { statusChange: { from: ["active"] } }],
    ["statusChange without where it starts", terminate, { statusChange: { to: ["terminated"] } }],
    ["an empty from", terminate, { statusChange: { from: [], to: ["terminated"] } }],
    ["an unknown to", terminate, { statusChange: { from: ["active"], to: ["retired"] } }],
    [
      "an extra field in statusChange",
      terminate,
      { statusChange: { from: ["active"], to: ["terminated"], force: true } },
    ],
    [
      "a statusChange with getters",
      terminate,
      {
        statusChange: Object.defineProperty({ from: ["active"] }, "to", {
          get: () => ["terminated"],
          enumerable: true,
        }),
      },
    ],
  ])("refuses %s before touching the database", async (_case, changes, options) => {
    await expect(
      service.updatePerson(user, someId, 1, changes, options as never),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it.each([
    ["a request id that is not text", 7],
    ["an empty request id", ""],
    ["a request id that is too long", "r".repeat(101)],
    ["a request id with spaces", "request id"],
  ])("refuses %s before touching the database", async (_case, requestId) => {
    await expect(
      service.updatePerson(user, someId, 1, { jobTitle: "x" }, { requestId } as never),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("the hr role from the application, which only the command line gives", () => {
  it("is refused by setRole and invite before the database or any email", async () => {
    const inviteByEmail = vi.fn();
    const withAuth = createPeopleService({
      client: unusedClient,
      database: "unused",
      auth: { inviteByEmail, ban: vi.fn(), unban: vi.fn() } as never,
    });
    await expect(
      withAuth.setRole(user, "00000000-0000-4000-8000-000000000002", 1, "hr"),
    ).rejects.toMatchObject({ code: "not_authorized" });
    await expect(withAuth.invite(user, someId, "hr")).rejects.toMatchObject({
      code: "not_authorized",
    });
    expect(inviteByEmail).not.toHaveBeenCalled();
  });
});

/*
 * One set of person rules for both writers (rules.ts): the command line may place the first person
 * as the root and creates people active; the application always names a manager and may create a
 * person on leave.
 */
describe("parsePersonInput, shared by the command line and the application", () => {
  const commandLine = { allowRoot: true, statuses: ["active"] } as const;
  const application = { allowRoot: false, statuses: ["active", "on_leave"] } as const;
  const valid = {
    employeeNumber: "E-0001",
    workEmail: "avery.quinn@example.com",
    name: { given: "Avery", family: "Quinn" },
    jobTitle: "Payroll specialist",
    departmentId: someId,
    locationId: someId,
    startDate: new Date("2026-01-05"),
    managerId: someId,
  };

  it("gives both callers the same checked person", () => {
    const expected = { ...parsePersonInput(valid, commandLine) };
    expect(parsePersonInput(valid, application)).toEqual(expected);
    expect(expected).toMatchObject({ employmentStatus: "active", employeeNumber: "E-0001" });
  });

  it("accepts a root (no manager) from the command line only", () => {
    const rootPerson = { ...valid, managerId: null };
    expect(parsePersonInput(rootPerson, commandLine).managerId).toBeNull();
    expect(() => parsePersonInput(rootPerson, application)).toThrow(/needs a manager/);
  });

  it("accepts on leave from the application only, and terminated from neither", () => {
    const onLeave = { ...valid, employmentStatus: "on_leave" };
    expect(parsePersonInput(onLeave, application).employmentStatus).toBe("on_leave");
    expect(() => parsePersonInput(onLeave, commandLine)).toThrow(/status/);
    for (const options of [commandLine, application]) {
      expect(() => parsePersonInput({ ...valid, employmentStatus: "terminated" }, options)).toThrow(
        /status/,
      );
    }
  });

  it.each([
    ["a work email with a trailing newline", { workEmail: "avery.quinn@example.com\n" }],
    ["an employee number with a trailing newline", { employeeNumber: "E-0001\n" }],
    ["a work email on another domain", { workEmail: "avery.quinn@example.org" }],
    ["a work email on a lookalike domain", { workEmail: "avery.quinn@example.com.evil.test" }],
    ["an uppercase work email", { workEmail: "Avery.Quinn@example.com" }],
    ["an empty job title", { jobTitle: "" }],
    ["a name without a family name", { name: { given: "Avery" } }],
    ["a name with an unknown part", { name: { given: "A", family: "Q", title: "Dr" } }],
    ["a start date that is not a date", { startDate: "2026-01-05" }],
    ["a manager id that is an operator object", { managerId: { $ne: null } }],
    ["an unknown field", { version: 7 }],
  ])("refuses %s for both callers", (_case, change) => {
    for (const options of [commandLine, application]) {
      expect(() => parsePersonInput({ ...valid, ...change }, options)).toThrow(
        expect.objectContaining({ code: "invalid_input" }),
      );
    }
  });

  it("refuses an inherited or accessor field for both callers", () => {
    const inherited = Object.assign(Object.create({ jobTitle: "Inherited" }), valid);
    const withGetter = { ...valid };
    Object.defineProperty(withGetter, "jobTitle", { get: () => "Changing", enumerable: true });
    for (const options of [commandLine, application]) {
      expect(() => parsePersonInput(inherited, options)).toThrow(/plain object/);
      expect(() => parsePersonInput(withGetter, options)).toThrow(/plain value/);
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
