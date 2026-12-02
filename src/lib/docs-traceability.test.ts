import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/*
 * The map of retired PostgreSQL membership assertions (docs/traceability/postgres-memberships.md)
 * must account for every assertion of the two retired test files, kept unchanged beside it, and
 * each replacement it names must exist under that exact title. A parameterised test is named by its
 * literal title template, so renaming a test means updating the map.
 */

const root = process.cwd();
const folder = join(root, "docs", "traceability");
const retiredFiles = ["auth-memberships.test.sql", "set-membership-status.test.sql"];

/** The pgTAP functions that make an assertion; plan() and finish() do not. */
const assertionFunctions = new Set([
  "ok",
  "is",
  "isnt",
  "is_empty",
  "isnt_empty",
  "results_eq",
  "throws_ok",
  "lives_ok",
]);

type Assertion = { fn: string; description: string | null };

/**
 * Every `select <function>(...)` in a pgTAP file, with its last argument when that is a string
 * literal. Quotes, doubled quotes and dollar-quoted bodies are skipped, so a call over several lines
 * or with SQL inside is read whole.
 */
function assertionsIn(sql: string): Assertion[] {
  const found: Assertion[] = [];
  const call = /select\s+([a-z_]+)\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = call.exec(sql))) {
    const fn = match[1].toLowerCase();
    const args: string[] = [];
    let current = "";
    let depth = 1;
    let index = call.lastIndex;
    while (index < sql.length && depth > 0) {
      const char = sql[index];
      if (char === "'") {
        let end = index + 1;
        while (!(sql[end] === "'" && sql[end + 1] !== "'")) end += sql[end] === "'" ? 2 : 1;
        current += sql.slice(index, end + 1);
        index = end + 1;
        continue;
      }
      const dollar = /^\$[a-z_]*\$/i.exec(sql.slice(index));
      if (dollar) {
        const end = sql.indexOf(dollar[0], index + dollar[0].length) + dollar[0].length;
        current += sql.slice(index, end);
        index = end;
        continue;
      }
      if (char === "(") depth += 1;
      if (char === ")" && --depth === 0) {
        args.push(current);
        index += 1;
        break;
      }
      if (char === "," && depth === 1) {
        args.push(current);
        current = "";
      } else {
        current += char;
      }
      index += 1;
    }
    call.lastIndex = index;
    if (!assertionFunctions.has(fn)) continue;
    const last = args.at(-1)?.trim() ?? "";
    const literal = /^'([\s\S]*)'$/.exec(last);
    found.push({ fn, description: literal ? literal[1].replaceAll("''", "'") : null });
  }
  return found;
}

type Row = { file: string; index: number; assertion: string; replacement: string; title: string };

function mapRows(): Row[] {
  const text = readFileSync(join(folder, "postgres-memberships.md"), "utf8");
  return text
    .split("\n")
    .filter((line) => /^\|\s*[a-z-]+\.test\.sql\s*\|/.test(line))
    .map((line) => {
      const [file, index, assertion, replacement, title] = line
        .split("|")
        .slice(1, -1)
        .map((cell) => cell.trim());
      return { file, index: Number(index), assertion, replacement, title };
    });
}

describe("the retired membership assertion map", () => {
  const rows = mapRows();

  it.each(retiredFiles)("lists every assertion of %s, by position", (file) => {
    const sql = readFileSync(join(folder, "retired-pgtap", file), "utf8");
    const planned = Number(/select\s+plan\((\d+)\)/i.exec(sql)?.[1]);
    const assertions = assertionsIn(sql);
    // The parser must find exactly the assertions the file itself planned (53 and 16).
    expect(assertions).toHaveLength(planned);
    expect(planned).toBe(file.startsWith("auth") ? 53 : 16);
    for (const assertion of assertions) {
      expect(
        assertion.description,
        `${file}: ${assertion.fn} without a description`,
      ).not.toBeNull();
    }
    const listed = rows.filter((row) => row.file === file);
    expect(listed.map((row) => row.index)).toEqual(assertions.map((_, index) => index + 1));
    expect(listed.map((row) => row.assertion)).toEqual(assertions.map((a) => a.description));
  });

  it("has no rows for other files", () => {
    expect(rows.filter((row) => !retiredFiles.includes(row.file))).toEqual([]);
    expect(rows).toHaveLength(69);
  });

  it("names replacement tests that exist under those exact titles", () => {
    for (const row of rows) {
      const where = `${row.file} #${row.index}`;
      if (row.replacement === "none") {
        expect(row.title.length, `${where}: a reason is required`).toBeGreaterThan(20);
        continue;
      }
      const path = join(root, row.replacement);
      expect(existsSync(path), `${where}: ${row.replacement}`).toBe(true);
      expect(readFileSync(path, "utf8").includes(row.title), `${where}: "${row.title}"`).toBe(true);
    }
  });

  it("reads multi-line, quoted and dollar-quoted assertions (fixture)", () => {
    const sql = `select plan(3);
select ok(
  true,
  'it''s fine'
);
select throws_ok(
  $$ select 'a, b' $$,
  '42501', null, 'refused'
);
select is(1, 1);
select finish();`;
    expect(assertionsIn(sql)).toEqual([
      { fn: "ok", description: "it's fine" },
      { fn: "throws_ok", description: "refused" },
      { fn: "is", description: null },
    ]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
