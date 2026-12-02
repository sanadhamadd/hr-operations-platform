import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

/*
 * Memberships live in MongoDB only, and PostgreSQL's copy is dropped: its schema, table, functions
 * and owner roles. Nothing may name them again, in any spelling: an RPC call with either quote, a
 * variable function name, a REST path, the private schema or a role (Hunter T6b2c 4, T7a L1).
 * Application, script, test and CI files are scanned. A file that only mentions a name (a scan, an
 * absence test) builds it from parts, so it does not match.
 *
 * docs/ is deliberately not scanned: docs/traceability keeps the retired database tests and the
 * map of what replaced each of their assertions, which must name the retired objects. supabase/ is
 * not scanned either: the migrations that created and dropped the objects are its history.
 */
const names = [
  ["current", "membership"],
  ["app", "private"],
  ["provision", "membership"],
  ["set", "membership", "status"],
  ["set", "membership", "role"],
  ["caller", "id"],
  ["app", "provisioner"],
  ["app", "function", "owner"],
  ["app", "table", "owner"],
].map((parts) => parts.join("_"));

const root = process.cwd();

function sourceFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx|mts|js|mjs|cjs|ya?ml)$/.test(entry.name)
      ? [relative(root, path).split(sep).join("/")]
      : [];
  });
}

function read(directories: string[]): Map<string, string> {
  return new Map(
    directories
      .flatMap((directory) => sourceFiles(join(root, directory)))
      .map((file) => [file, readFileSync(join(root, file), "utf8")]),
  );
}

/** The files among `files` that name a retired membership object. */
function readers(files: ReadonlyMap<string, string>): string[] {
  return [...files]
    .filter(([, text]) => names.some((name) => text.includes(name)))
    .map(([path]) => path);
}

describe("PostgreSQL's retired membership objects", () => {
  it("are named by no application, script, test or CI file", () => {
    expect(readers(read(["src", "scripts", "tests", ".github"]))).toEqual([]);
  });

  it("would catch a read or write in any spelling (fixture)", () => {
    const fixture = new Map([
      ["src/app/a.ts", `await supabase.rpc('${names[0]}');`],
      ["src/app/b.ts", `const fn = "${names[0]}"; await supabase.rpc(fn);`],
      ["src/app/c.ts", `await fetch(url + "/rest/v1/rpc/${names[0]}");`],
      ["src/app/d.ts", `select role from ${names[1]}.memberships`],
      ["src/lib/auth/e.ts", `await admin.rpc("${names[2]}", args);`],
      ["tests/data/f.test.ts", `await admin.rpc("${names[3]}", args);`],
      ["tests/integration/g.test.ts", `await admin.rpc("${names[4]}", args);`],
      ["scripts/h.mjs", `select ${names[5]}()`],
      [".github/workflows/i.yml", `run: psql -c "set role ${names[6]}"`],
      ["src/app/j.ts", `await admin.rpc("end_user_sessions", args);`],
    ]);
    expect(readers(fixture)).toEqual([
      "src/app/a.ts",
      "src/app/b.ts",
      "src/app/c.ts",
      "src/app/d.ts",
      "src/lib/auth/e.ts",
      "tests/data/f.test.ts",
      "tests/integration/g.test.ts",
      "scripts/h.mjs",
      ".github/workflows/i.yml",
    ]);
  });
});

/*
 * A deleted Supabase account leaves its MongoDB membership behind, which the reconciliation report
 * lists; until it exists, accounts are deleted only by tests (and by hand in a hosted dashboard).
 * No application or script file may delete a Supabase user.
 */
const deletesUser = /\bdeleteUser\s*\(/;

describe("Supabase account deletion", () => {
  it("happens in no application or script file", () => {
    const deleters = [...read(["src", "scripts"])]
      .filter(([path, text]) => !/\.test\./.test(path) && deletesUser.test(text))
      .map(([path]) => path);
    expect(deleters).toEqual([]);
  });

  it("would catch a file deleting one (fixture)", () => {
    expect(deletesUser.test("await admin.auth.admin.deleteUser(userId);")).toBe(true);
    expect(deletesUser.test("await admin.auth.admin.listUsers();")).toBe(false);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
