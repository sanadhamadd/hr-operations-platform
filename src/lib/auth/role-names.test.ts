import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

/*
 * PostgreSQL stores the HR role under an older name; everywhere else it is "hr". The old name may appear
 * only where PostgreSQL is written or read on purpose, until its membership table is retired. Any
 * other file naming it would be translating roles of its own, which the session move must not
 * depend on.
 */
const oldName = ["hr", "admin"].join("_");

const allowed = [
  // Writes PostgreSQL's membership alongside MongoDB until PostgreSQL's table is retired.
  "src/lib/auth/provisioning.ts",
  "src/lib/auth/provisioning.test.ts",
  // Integration tests of PostgreSQL's own functions, retired with them.
  "tests/integration/access.test.ts",
  // The contract suite, which seeds and compares both stores.
  "tests/integration/membership-contract.test.ts",
  "tests/integration/support.ts",
];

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

/** The files among `files` (path to text) that name the old role but are not allowed to. */
function unexpectedNamers(files: ReadonlyMap<string, string>): string[] {
  return [...files]
    .filter(([path, text]) => text.includes(oldName) && !allowed.includes(path))
    .map(([path]) => path);
}

describe("PostgreSQL's name for the HR role", () => {
  it("appears only where PostgreSQL is written, read or compared on purpose", () => {
    const files = new Map(
      ["src", "scripts", "tests"]
        .flatMap((directory) => sourceFiles(join(root, directory)))
        .map((file) => [file, readFileSync(join(root, file), "utf8")]),
    );
    expect(unexpectedNamers(files)).toEqual([]);
  });

  it("would catch another file naming it (fixture)", () => {
    const fixture = new Map([
      ["src/app/example.ts", `const role = "${oldName}";`],
      // The session reads MongoDB now, so the access module may no longer translate the old role.
      ["src/lib/auth/access.ts", `role === "${oldName}"`],
      ["src/lib/auth/provisioning.ts", `new_role: "${oldName}"`],
    ]);
    expect(unexpectedNamers(fixture)).toEqual(["src/app/example.ts", "src/lib/auth/access.ts"]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
