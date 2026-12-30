import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

const sourceRoot = join(process.cwd(), "src");

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const allFiles = sourceFiles(sourceRoot).map((path) => relative(process.cwd(), path));

// The only two modules that may read the secret key: the command-line provisioner and the account
// operations of the privileged people service.
const keyHolders = [
  join("src", "lib", "auth", "provisioning.ts"),
  join("src", "lib", "auth", "admin.ts"),
];

// Every module a source loads: static imports and re-exports, dynamic import() and require(), in
// any quote style, resolved to its path in the repository without extension or /index, so "x",
// "x.ts", "x.mts" and "x/index.ts" are the same module.
const loadPattern =
  /(?:\bfrom\s*|\bimport\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)(["'`])([^"'`]+)\1/g;

function loadedModules(file: string, source: string): string[] {
  return [...source.matchAll(loadPattern)].flatMap(([, , specifier]) => {
    let target: string;
    if (specifier.startsWith("@/")) target = posix.join("src", specifier.slice(2));
    else if (specifier.startsWith("."))
      target = posix.join(posix.dirname(toPosix(file)), specifier);
    else return [];
    return [target.replace(/\.(ts|tsx|mts|cts|js|mjs)$/, "").replace(/\/index$/, "")];
  });
}

const toPosix = (path: string) => path.split(sep).join("/");
const loads = (file: string, source: string, module: string) =>
  loadedModules(file, source).includes(module);
const adminModule = "src/lib/auth/admin";
const provisioningModule = "src/lib/auth/provisioning";

const applicationFiles = allFiles.filter((path) => !keyHolders.includes(path));

describe("privileged credential isolation", () => {
  it("finds the application source files", () => {
    expect(applicationFiles.length).toBeGreaterThan(20);
  });

  it.each(applicationFiles)("%s does not read the secret key or import provisioning", (path) => {
    const source = readFileSync(path, "utf8");

    expect(source).not.toContain("SUPABASE_SECRET_KEY");
    expect(source).not.toContain("SERVICE_ROLE");
    expect(loads(path, source, provisioningModule)).toBe(false);
  });

  it.each([
    ["src/app/page.tsx", 'import { supabaseAuthAdmin } from "@/lib/auth/admin";'],
    ["src/lib/data/x.ts", 'export { supabaseAuthAdmin } from "../auth/admin.ts";'],
    ["src/app/page.tsx", 'const admin = await import("@/lib/auth/admin/index.ts");'],
    ["src/lib/auth/other.ts", "const admin = require(`./admin.mts`);"],
  ])("recognises a load of the account operations from %s: %s", (file, source) => {
    expect(loads(file, source, adminModule)).toBe(true);
  });

  it.each([
    ["src/lib/auth/other.ts", 'import { invite } from "./provisioning.ts";'],
    ["src/app/page.tsx", 'const cli = await import("@/lib/auth/provisioning");'],
    ["src/app/page.tsx", 'const cli = require("../lib/auth/provisioning.mts");'],
  ])("recognises a load of the provisioning module from %s: %s", (file, source) => {
    expect(loads(file, source, provisioningModule)).toBe(true);
  });

  it("does not mistake a module of a similar name", () => {
    expect(
      loads("src/app/page.tsx", 'import { x } from "@/lib/auth/administration";', adminModule),
    ).toBe(false);
    expect(loads("src/app/admin/page.tsx", 'import { x } from "./admin";', adminModule)).toBe(
      false,
    );
  });

  it("lets only the people service import the account operations", () => {
    const importers = allFiles.filter((path) =>
      loads(path, readFileSync(path, "utf8"), adminModule),
    );
    expect(importers).toEqual([
      join("src", "lib", "data", "internal", "privileged", "people-service.ts"),
    ]);
  });

  it("lets only the people service read the people admin connection string", () => {
    // run-setup.ts writes it into .env.local for the server; nothing else names it.
    const readers = allFiles.filter((path) =>
      readFileSync(path, "utf8").includes("MONGODB_PEOPLE_ADMIN_URL"),
    );
    expect(readers.sort()).toEqual(
      [
        join("src", "lib", "data", "internal", "privileged", "people-service.ts"),
        join("src", "lib", "data", "internal", "run-setup.ts"),
      ].sort(),
    );
  });

  it("lets only the content service read the content admin connection string", () => {
    // run-setup.ts writes it into .env.local for the server; nothing else names it.
    const readers = allFiles.filter((path) =>
      readFileSync(path, "utf8").includes("MONGODB_CONTENT_ADMIN_URL"),
    );
    expect(readers.sort()).toEqual(
      [
        join("src", "lib", "data", "internal", "privileged", "content-service.ts"),
        join("src", "lib", "data", "internal", "run-setup.ts"),
      ].sort(),
    );
  });

  it("lets only the question service read the question user's connection string", () => {
    // run-setup.ts writes it into .env.local for the server; nothing else names it.
    const readers = allFiles.filter((path) =>
      readFileSync(path, "utf8").includes("MONGODB_QUESTIONS_URL"),
    );
    expect(readers.sort()).toEqual(
      [
        join("src", "lib", "data", "internal", "privileged", "question-service.ts"),
        join("src", "lib", "data", "internal", "run-setup.ts"),
      ].sort(),
    );
  });

  it("lets only the indexer read the indexer's connection string", () => {
    // run-setup.ts writes it into .env.data for the indexer's commands; the application's client
    // names it only to refuse it.
    const readers = allFiles.filter((path) =>
      readFileSync(path, "utf8").includes("MONGODB_INDEXER_URL"),
    );
    expect(readers.sort()).toEqual(
      [
        join("src", "lib", "data", "internal", "client.ts"),
        join("src", "lib", "data", "internal", "indexer", "indexer.ts"),
        join("src", "lib", "data", "internal", "run-setup.ts"),
      ].sort(),
    );
  });

  it("lets only the request service read the request user's connection string", () => {
    // run-setup.ts writes it into .env.local for the server; nothing else names it.
    const readers = allFiles.filter((path) =>
      readFileSync(path, "utf8").includes("MONGODB_REQUESTS_URL"),
    );
    expect(readers.sort()).toEqual(
      [
        join("src", "lib", "data", "internal", "privileged", "request-service.ts"),
        join("src", "lib", "data", "internal", "run-setup.ts"),
      ].sort(),
    );
  });

  it("keeps the form publisher's and retention command's connection strings to setup and each command", () => {
    // run-setup.ts writes them into .env.data for the command line; the application's client names
    // them only to refuse them. Each command reads its own: the form publisher's command and the
    // retention command.
    const commands: Record<string, string[]> = {
      MONGODB_FORMS_URL: [join("src", "lib", "data", "internal", "seed", "forms.ts")],
      MONGODB_RETENTION_URL: [join("src", "lib", "data", "internal", "retention.ts")],
    };
    for (const [name, command] of Object.entries(commands)) {
      const readers = allFiles.filter((path) => readFileSync(path, "utf8").includes(name));
      expect(readers.sort()).toEqual(
        [
          join("src", "lib", "data", "internal", "client.ts"),
          join("src", "lib", "data", "internal", "run-setup.ts"),
          ...command,
        ].sort(),
      );
    }
  });

  it("keeps the notifier's connection string to setup, the client's refusal and the notifier", () => {
    // run-setup.ts writes it into .env.data; the application's client names it only to refuse it;
    // only files under the notifier's own folder may read it. The notifier's task pins its one
    // reader itself.
    const notifierFolder = join("src", "lib", "data", "internal", "notifier") + sep;
    const readers = allFiles.filter((path) =>
      readFileSync(path, "utf8").includes("MONGODB_NOTIFIER_URL"),
    );
    expect(
      readers.filter(
        (path) =>
          !path.startsWith(notifierFolder) &&
          path !== join("src", "lib", "data", "internal", "client.ts") &&
          path !== join("src", "lib", "data", "internal", "run-setup.ts"),
      ),
    ).toEqual([]);
    expect(readers).toContain(join("src", "lib", "data", "internal", "run-setup.ts"));
    expect(readers).toContain(join("src", "lib", "data", "internal", "client.ts"));
  });

  it("lets only the notification service read the notices connection string", () => {
    // run-setup.ts writes it into .env.local for the server; nothing else names it.
    const readers = allFiles.filter((path) =>
      readFileSync(path, "utf8").includes("MONGODB_NOTICES_URL"),
    );
    expect(readers.sort()).toEqual(
      [
        join("src", "lib", "data", "internal", "privileged", "notification-service.ts"),
        join("src", "lib", "data", "internal", "run-setup.ts"),
      ].sort(),
    );
  });

  it("lets only the suggestion service read the suggestion user's connection string", () => {
    // run-setup.ts writes it into .env.local for the server; nothing else names it.
    const readers = allFiles.filter((path) =>
      readFileSync(path, "utf8").includes("MONGODB_SUGGESTIONS_URL"),
    );
    expect(readers.sort()).toEqual(
      [
        join("src", "lib", "data", "internal", "privileged", "suggestion-service.ts"),
        join("src", "lib", "data", "internal", "run-setup.ts"),
      ].sort(),
    );
  });

  it("keeps the access log's connection string to setup until its service reads it", () => {
    // run-setup.ts writes it into .env.local; it later gains exactly its one service file.
    for (const name of ["MONGODB_ACCESS_LOG_URL"]) {
      const readers = allFiles.filter((path) => readFileSync(path, "utf8").includes(name));
      expect(readers.sort(), name).toEqual([
        join("src", "lib", "data", "internal", "run-setup.ts"),
      ]);
    }
  });

  it("keeps the four new users' passwords to setup", () => {
    for (const name of [
      "MONGODB_NOTIFIER_PASSWORD",
      "MONGODB_NOTICES_PASSWORD",
      "MONGODB_SUGGESTIONS_PASSWORD",
      "MONGODB_ACCESS_LOG_PASSWORD",
    ]) {
      const readers = allFiles.filter((path) => readFileSync(path, "utf8").includes(name));
      expect(readers, name).toEqual([join("src", "lib", "data", "internal", "run-setup.ts")]);
    }
  });

  it("keeps the migration user's password to setup and the reconciliation check", () => {
    // run-setup.ts creates the migration user; the reconciliation check signs in as it to read audit
    // events, held to reading by its source pin and recording.
    const readers = allFiles.filter((path) =>
      readFileSync(path, "utf8").includes("MONGODB_ADMIN_PASSWORD"),
    );
    expect(readers.sort()).toEqual(
      [
        join("src", "lib", "data", "internal", "reconcile-requests.ts"),
        join("src", "lib", "data", "internal", "run-setup.ts"),
      ].sort(),
    );
  });

  const peopleServiceModule = "src/lib/data/internal/privileged/people-service";
  const peopleChangesModule = "src/lib/data/access/people-changes";
  /** Files outside the data layer's internals that load `module`. */
  const loadersOf = (module: string, files: Record<string, string>) =>
    Object.entries(files)
      .filter(([path, source]) => loads(path, source, module))
      .map(([path]) => toPosix(path))
      .filter((path) => !path.startsWith("src/lib/data/internal/"))
      .sort();
  const sources = () =>
    Object.fromEntries(allFiles.map((path) => [path, readFileSync(path, "utf8")]));

  it("lets only four access modules load the people service", () => {
    expect(loadersOf(peopleServiceModule, sources())).toEqual([
      "src/lib/data/access/acting-user.ts",
      "src/lib/data/access/enrolment.ts",
      "src/lib/data/access/password-expiry.ts",
      "src/lib/data/access/people-changes.ts",
    ]);
  });

  it("lets only the HR people actions load the people changes", () => {
    expect(loadersOf(peopleChangesModule, sources())).toEqual(["src/app/admin/people/actions.ts"]);
  });

  const contentServiceModule = "src/lib/data/internal/privileged/content-service";
  const policyChangesModule = "src/lib/data/access/policy-changes";
  const faqChangesModule = "src/lib/data/access/faq-changes";

  it("lets only the policy and FAQ changes load the content service", () => {
    expect(loadersOf(contentServiceModule, sources())).toEqual([
      "src/lib/data/access/faq-changes.ts",
      "src/lib/data/access/policy-changes.ts",
    ]);
  });

  it("lets only the HR FAQ actions load the FAQ changes", () => {
    expect(loadersOf(faqChangesModule, sources())).toEqual(["src/app/admin/faq/actions.ts"]);
  });

  it("lets only the HR policy actions load the policy changes", () => {
    expect(loadersOf(policyChangesModule, sources())).toEqual([
      "src/app/admin/policies/actions.ts",
    ]);
  });

  it("catches a page loading the people changes or the people service (fixture)", () => {
    const fixture = {
      "src/app/admin/people/page.tsx":
        'import { terminate } from "@/lib/data/access/people-changes";',
      "src/lib/data/access/reports.ts":
        'import { peopleService } from "../internal/privileged/people-service";',
    };
    expect(loadersOf(peopleChangesModule, fixture)).toEqual(["src/app/admin/people/page.tsx"]);
    expect(loadersOf(peopleServiceModule, fixture)).toEqual(["src/lib/data/access/reports.ts"]);
  });

  it("keeps both write credentials' names out of the actions and their results", () => {
    for (const path of [
      "src/app/admin/people/actions.ts",
      "src/app/admin/people/action-results.ts",
      "src/app/admin/policies/actions.ts",
      "src/app/admin/faq/actions.ts",
    ]) {
      const source = readFileSync(path, "utf8");
      expect(source, path).not.toContain("MONGODB_PEOPLE_ADMIN_URL");
      expect(source, path).not.toContain("MONGODB_CONTENT_ADMIN_URL");
      expect(source, path).not.toContain("SUPABASE_SECRET_KEY");
    }
  });

  it("exposes no Supabase settings to browser code through NEXT_PUBLIC variables", () => {
    for (const path of applicationFiles) {
      expect(readFileSync(path, "utf8")).not.toContain("NEXT_PUBLIC_");
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
