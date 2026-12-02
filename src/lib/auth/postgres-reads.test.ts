import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

/*
 * Memberships live in MongoDB only. PostgreSQL's old membership schema, table and functions are no
 * longer read or written by anything, in any spelling: an RPC call with either quote, a variable
 * function name, a REST path, or the private schema itself (Hunter T6b2c 4). Every application,
 * script and test file is scanned. A file that only mentions a name (a scan, an assertion that a
 * page never shows it) builds it from parts, so it does not match.
 */
const names = [
  ["current", "membership"],
  ["app", "private"],
  ["provision", "membership"],
  ["set", "membership", "status"],
  ["set", "membership", "role"],
].map((parts) => parts.join("_"));

/**
 * Files that still call the functions, each until the database migration that drops them: the
 * integration test proving the data API refuses them to a signed-in user and to a forged token.
 */
const allowed = ["tests/integration/access.test.ts"];

const root = process.cwd();

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx|mts|js|mjs|cjs)$/.test(entry.name)
      ? [relative(root, path).split(sep).join("/")]
      : [];
  });
}

/** The files among `files` that name a retired membership object and are not allowed to. */
function readers(files: ReadonlyMap<string, string>): string[] {
  return [...files]
    .filter(([path, text]) => names.some((name) => text.includes(name)) && !allowed.includes(path))
    .map(([path]) => path);
}

describe("PostgreSQL's membership objects", () => {
  it("are named by no application, script or test file", () => {
    const files = new Map(
      ["src", "scripts", "tests"]
        .flatMap((directory) => sourceFiles(join(root, directory)))
        .map((file) => [file, readFileSync(join(root, file), "utf8")]),
    );
    expect(readers(files)).toEqual([]);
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
      ["tests/integration/access.test.ts", `await fetch(url + "/rest/v1/rpc/${names[2]}");`],
      ["src/app/h.ts", `await admin.rpc("end_user_sessions", args);`],
    ]);
    expect(readers(fixture)).toEqual([
      "src/app/a.ts",
      "src/app/b.ts",
      "src/app/c.ts",
      "src/app/d.ts",
      "src/lib/auth/e.ts",
      "tests/data/f.test.ts",
      "tests/integration/g.test.ts",
    ]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
