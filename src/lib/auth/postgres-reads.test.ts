import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

/*
 * The session reads memberships from MongoDB. A read of PostgreSQL's old membership, in any
 * spelling (an RPC call with either quote, a variable function name, a REST path to the
 * function, or the private schema itself), would bring back an authority that returns a stale
 * role (Hunter T6b2c 4). No application file may name the function or the schema. The command
 * line's writes use other functions and are retired with the table.
 */
const names = [["current", "membership"].join("_"), ["app", "private"].join("_")];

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

/** The files among `files` that name the old membership function or schema. */
function readers(files: ReadonlyMap<string, string>): string[] {
  return [...files]
    .filter(([, text]) => names.some((name) => text.includes(name)))
    .map(([path]) => path);
}

describe("PostgreSQL's membership", () => {
  it("is read by no application file", () => {
    const files = new Map(
      ["src", "scripts"]
        .flatMap((directory) => applicationFiles(join(root, directory)))
        .map((file) => [file, readFileSync(join(root, file), "utf8")]),
    );
    expect(readers(files)).toEqual([]);
  });

  it("would catch a read in any spelling (fixture)", () => {
    const fixture = new Map([
      ["src/app/a.ts", `await supabase.rpc('${names[0]}');`],
      ["src/app/b.ts", `const fn = "${names[0]}"; await supabase.rpc(fn);`],
      ["src/app/c.ts", `await fetch(url + "/rest/v1/rpc/${names[0]}");`],
      ["src/app/d.ts", `select role from ${names[1]}.memberships`],
      ["src/app/e.ts", `await supabase.rpc("provision_membership", args);`],
    ]);
    expect(readers(fixture)).toEqual([
      "src/app/a.ts",
      "src/app/b.ts",
      "src/app/c.ts",
      "src/app/d.ts",
    ]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
