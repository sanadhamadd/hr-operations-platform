import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

/*
 * Every page and layout under src/app/admin checks HR access as the first statement of its default
 * export: before its params are read, before notFound() and before any data is read, so an
 * unauthorised request learns nothing from how the page answers.
 */

const gates = new Set(["requireHrAccess", "requireHrAction"]);

/** The call a statement awaits, if it is `await gate(...)` or `const x = await gate(...)`. */
function awaitedCallee(statement: ts.Statement): string | null {
  let expression: ts.Expression | undefined;
  if (ts.isExpressionStatement(statement)) expression = statement.expression;
  if (ts.isVariableStatement(statement)) {
    const [declaration, ...rest] = statement.declarationList.declarations;
    if (rest.length === 0) expression = declaration.initializer;
  }
  if (!expression || !ts.isAwaitExpression(expression)) return null;
  const call = expression.expression;
  if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return null;
  return call.expression.text;
}

/** Whether the default export's first statement awaits an HR gate. */
function gatesFirst(source: string): boolean {
  const file = ts.createSourceFile(
    "page.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  for (const statement of file.statements) {
    if (!ts.isFunctionDeclaration(statement)) continue;
    const modifiers = ts.getModifiers(statement) ?? [];
    const isDefault =
      modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) &&
      modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword);
    if (!isDefault || !statement.body) continue;
    const [first] = statement.body.statements;
    const callee = first ? awaitedCallee(first) : null;
    return callee !== null && gates.has(callee);
  }
  return false;
}

function routeFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return routeFiles(path);
    return entry.name === "page.tsx" || entry.name === "layout.tsx" ? [path] : [];
  });
}

describe("the HR area", () => {
  const files = routeFiles(join(process.cwd(), "src/app/admin"));

  it("finds the people pages", () => {
    const names = files.map((file) => relative(join(process.cwd(), "src/app/admin"), file));
    expect(names).toEqual(
      expect.arrayContaining([
        "layout.tsx",
        "people/layout.tsx",
        "people/page.tsx",
        "people/[id]/page.tsx",
        "people/[id]/team/page.tsx",
        "people/[id]/history/page.tsx",
      ]),
    );
  });

  it.each(files.map((file) => [relative(process.cwd(), file), file]))(
    "%s checks HR access first",
    (_name, file) => {
      expect(gatesFirst(readFileSync(file, "utf8"))).toBe(true);
    },
  );
});

describe("the scan", () => {
  it.each([
    ["an awaited gate", "export default async function P() { await requireHrAccess(); }"],
    [
      "a gate whose result is kept",
      "export default async function P() { const { capabilities } = await requireHrAction({}); }",
    ],
  ])("accepts %s", (_case, source) => {
    expect(gatesFirst(source)).toBe(true);
  });

  it.each([
    [
      "a gate after a read",
      "export default async function P({ params }) { const { id } = await params; await requireHrAccess(); }",
    ],
    [
      "a gate after notFound",
      "export default async function P() { notFound(); await requireHrAccess(); }",
    ],
    ["a gate that is not awaited", "export default async function P() { requireHrAccess(); }"],
    ["another call first", "export default async function P() { await requireAccess(); }"],
    ["no default export", "export async function P() { await requireHrAccess(); }"],
    ["an empty page", "export default async function P() {}"],
  ])("refuses %s", (_case, source) => {
    expect(gatesFirst(source)).toBe(false);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
