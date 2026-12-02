import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

import type { MongoClient } from "mongodb";
import { describe, expect, it, vi } from "vitest";

import { createProvisioner, createProvisionerWithTestHooks, openProvisioner } from "./provisioner";

const root = process.cwd();

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx|mts|js|mjs)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [relative(root, path).split(sep).join("/")]
      : [];
  });
}

/** The files among `files` (path to text) that name `token` but are not in `allowed`. */
function unexpectedNamers(
  token: string,
  allowed: readonly string[],
  files: ReadonlyMap<string, string>,
): string[] {
  return [...files]
    .filter(([path, text]) => text.includes(token) && !allowed.includes(path))
    .map(([path]) => path);
}

const applicationFiles = new Map(
  ["src", "scripts"]
    .flatMap((directory) => sourceFiles(join(root, directory)))
    .map((file) => [file, readFileSync(join(root, file), "utf8")]),
);

const provisionerFile = "src/lib/data/internal/provisioner/provisioner.ts";

describe("the provisioner connection", () => {
  // data:setup writes the value into .env.data for the command line; it never reads it.
  // The application's client names it only to refuse it (Hunter T6a3 L1); the provisioning
  // command line reads it from .env.data to open the provisioner (Hunter T6a4 L4).
  const readers = [
    "src/lib/auth/provisioning.ts",
    provisionerFile,
    "src/lib/data/internal/run-setup.ts",
    "src/lib/data/internal/client.ts",
  ];

  it("is named by the provisioner and the setup command alone", () => {
    expect(unexpectedNamers("MONGODB_PROVISIONER_URL", readers, applicationFiles)).toEqual([]);
  });

  it("would catch another file reading it", () => {
    const fixture = new Map([
      ["src/app/page.tsx", "const url = process.env.MONGODB_PROVISIONER_URL;"],
      [provisionerFile, "env.MONGODB_PROVISIONER_URL"],
    ]);
    expect(unexpectedNamers("MONGODB_PROVISIONER_URL", readers, fixture)).toEqual([
      "src/app/page.tsx",
    ]);
  });

  it("refuses to start without its URL, or with a remote URL without TLS", () => {
    expect(() => openProvisioner({ MONGODB_DATABASE: "hr" })).toThrow(/MONGODB_PROVISIONER_URL/);
    expect(() =>
      openProvisioner({
        MONGODB_PROVISIONER_URL: "mongodb://hr-provisioner:secret@db.example.com/",
        MONGODB_DATABASE: "hr",
      }),
    ).toThrow(/TLS/);
  });

  it.each([
    ["another user", { username: "hr-people-admin", source: "unused" }],
    ["the right user of another database", { username: "hr-provisioner", source: "other" }],
    ["no credentials", undefined],
  ])("refuses a client connected as %s", (_case, credentials) => {
    const client = { options: { credentials } } as unknown as MongoClient;
    expect(() => createProvisioner({ client, database: "unused" })).toThrow(
      "The provisioner must connect as the provisioner user of its database.",
    );
  });
});

describe("the provisioner module", () => {
  const importers = ["src/lib/auth/provisioning.ts"];

  it("is imported by the provisioning command line alone", () => {
    expect(unexpectedNamers("provisioner/provisioner", importers, applicationFiles)).toEqual([]);
  });

  it("would catch another file importing it", () => {
    const fixture = new Map([
      [
        "src/app/admin/actions.ts",
        'import { openProvisioner } from "@/lib/data/internal/provisioner/provisioner";',
      ],
      ["src/lib/auth/provisioning.ts", 'from "../data/internal/provisioner/provisioner";'],
    ]);
    expect(unexpectedNamers("provisioner/provisioner", importers, fixture)).toEqual([
      "src/app/admin/actions.ts",
    ]);
  });
});

/*
 * trustFactors decides which authenticators count for HR access. Today only the test fixtures call
 * it; a command-line or application caller must be a reviewed change that adds itself here
 * (Hunter T10a1b L6).
 */
describe("the trust writer", () => {
  /**
   * The identifier itself, however it is reached: a method call, a destructured or renamed
   * binding, or a bracketed name (C's T10a1b nit). The provisioner, which defines it, is the one
   * file allowed to name it.
   */
  const trustWriter = /\btrustFactors\b/;
  const namers = (files: ReadonlyMap<string, string>) =>
    [...files]
      .filter(([path, text]) => trustWriter.test(text) && path !== provisionerFile)
      .map(([path]) => path);

  it("is named by no application or script file but the provisioner", () => {
    expect(trustWriter.test(applicationFiles.get(provisionerFile) ?? "")).toBe(true);
    expect(namers(applicationFiles)).toEqual([]);
  });

  it.each([
    ["a method call", "await stores.provisioner.trustFactors(userId, ids);"],
    ["a destructured binding", "const { trustFactors: trust } = stores.provisioner;"],
    ["a bracketed name", 'await provisioner["trustFactors"](userId, ids);'],
    ["a template-quoted name", "await provisioner[`trustFactors`](userId, ids);"],
  ])("would catch a new caller through %s", (_case, source) => {
    const fixture = new Map([
      ["src/lib/auth/provisioning.ts", source],
      [provisionerFile, "async trustFactors(userInput, factorInput, options = {}) {"],
    ]);
    expect(namers(fixture)).toEqual(["src/lib/auth/provisioning.ts"]);
  });
});

describe("the provisioner's writable transaction", () => {
  const allowed = ["src/lib/data/internal/privileged/transaction.ts", provisionerFile];

  it("is used by the provisioner alone", () => {
    expect(unexpectedNamers("inProvisionerTransaction", allowed, applicationFiles)).toEqual([]);
    expect(unexpectedNamers("provisionerContext", allowed.slice(0, 1), applicationFiles)).toEqual(
      [],
    );
  });

  it("would catch another module using it", () => {
    const fixture = new Map([
      ["src/lib/data/internal/privileged/people-service.ts", "inProvisionerTransaction(client"],
    ]);
    expect(unexpectedNamers("inProvisionerTransaction", allowed, fixture)).toEqual([
      "src/lib/data/internal/privileged/people-service.ts",
    ]);
  });
});

describe("the provisioner's test hooks", () => {
  const unusedClient = {
    options: { credentials: { username: "hr-provisioner", source: "unused" } },
  } as unknown as MongoClient;

  it("are named by no application file but the provisioner", () => {
    expect(
      unexpectedNamers("createProvisionerWithTestHooks", [provisionerFile], applicationFiles),
    ).toEqual([]);
  });

  it("refuse to run outside the test runner", () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(() =>
        createProvisionerWithTestHooks({ client: unusedClient, database: "unused" }, {}),
      ).toThrow(/only under the test runner/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("the provisioner under plain Node", () => {
  it("loads through the shared loader, with no alias or server-only module", () => {
    const loader = pathToFileURL(join(root, "src/lib/data/internal/provisioner/loader.ts")).href;
    const target = pathToFileURL(join(root, provisionerFile)).href;
    const script =
      `const { resolveExtensionlessImports } = await import(${JSON.stringify(loader)});` +
      "resolveExtensionlessImports();" +
      `const provisioner = await import(${JSON.stringify(target)});` +
      "console.log(Object.keys(provisioner).sort().join(','));";
    const run = spawnSync(
      process.execPath,
      [
        "--experimental-transform-types",
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        "--disable-warning=ExperimentalWarning",
        "--input-type=module",
        "--eval",
        script,
      ],
      { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, NODE_ENV: "test" } },
    );
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe(
      [
        "ProvisioningError",
        "createProvisioner",
        "createProvisionerWithTestHooks",
        "openProvisioner",
        "provisionerUser",
      ]
        .sort()
        .join(","),
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
