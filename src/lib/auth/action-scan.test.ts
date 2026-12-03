import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

/*
 * Every server action, and every page or route that reaches the data layer, starts from one of the
 * session's helpers, so nothing reads or changes data for a viewer the session has not authorized.
 * Files are parsed with the TypeScript compiler, so comments and strings never count:
 * - a "use server" file, or a file under src/app that imports @/lib/data/access, must call
 *   requireHrAction, authorizeApiRequest, requireHrAccess or requireEmployeeAccess; the one
 *   exception is a file whose only data import is the password-expiry module, which must call
 *   passwordChangeGate instead;
 * - none of them may re-export the data layer or load a module with a dynamic import, which the
 *   import check could not see through, and no function may declare its own "use server";
 * - every action a "use server" file exports (declarations, `export { x }`, aliases and default
 *   exports alike) is classified: one whose name starts with a fresh-action prefix, in any case and
 *   with or without an Action suffix, must call requireHrAction with freshWithin set; any other
 *   must be listed in plainActionNames. An unclassified action fails.
 * The import boundary (src/lib/data/import-boundary.test.ts) still decides which data modules a
 * file may import at all.
 */

const root = process.cwd();
const toPosix = (path: string) => path.split(sep).join("/");

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [toPosix(relative(root, path))]
      : [];
  });
}

const helpers = [
  "requireHrAction",
  "authorizeApiRequest",
  "requireHrAccess",
  "requireEmployeeAccess",
];

/** Name prefixes of server actions that change someone's factors, role or permissions. */
export const freshActionPrefixes = [
  "terminate",
  "setRole",
  "invite",
  "disable",
  "enable",
  "transferRoot",
  "changeManager",
  "return",
  "grant",
  "revoke",
];

/**
 * Exported server actions that change nothing about anyone's factors, role or permissions, so
 * need no recent code. A new action is added here or matches a prefix above; otherwise it fails.
 */
export const plainActionNames: readonly string[] = [];

const dataAccess = /^(?:@\/lib\/data\/access|(?:\.\.\/)+(?:lib\/)?data\/access)(?:\/|$)/;
const passwordExpiryModule = /data\/access\/password-expiry$/;

type Classification = "fresh" | "plain" | "unclassified";

export function classifyAction(name: string, plain: readonly string[] = plainActionNames) {
  const base = name.toLowerCase().replace(/action$/, "");
  if (base && freshActionPrefixes.some((prefix) => base.startsWith(prefix.toLowerCase()))) {
    return "fresh" satisfies Classification;
  }
  return (plain.includes(name) ? "plain" : "unclassified") satisfies Classification;
}

function parse(file: string, source: string): ts.SourceFile {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
}

/** Every node under `node`, depth first. */
function descendants(node: ts.Node): ts.Node[] {
  const found: ts.Node[] = [];
  const visit = (child: ts.Node) => {
    found.push(child);
    ts.forEachChild(child, visit);
  };
  ts.forEachChild(node, visit);
  return found;
}

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind) =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);

const isDirective = (statement: ts.Node, text: string) =>
  ts.isExpressionStatement(statement) &&
  ts.isStringLiteral(statement.expression) &&
  statement.expression.text === text;

/** Whether the file starts with a "use server" directive. */
function isServerActionFile(sf: ts.SourceFile): boolean {
  for (const statement of sf.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    if (statement.expression.text === "use server") return true;
  }
  return false;
}

/** The names of the functions called directly by identifier anywhere in `node`. */
function calledNames(node: ts.Node): Set<string> {
  const names = new Set<string>();
  for (const child of descendants(node)) {
    if (ts.isCallExpression(child) && ts.isIdentifier(child.expression)) {
      names.add(child.expression.text);
    }
  }
  return names;
}

/** Whether `node` calls requireHrAction with an object literal that sets freshWithin. */
function asksForFreshCode(node: ts.Node): boolean {
  return descendants(node).some((child) => {
    if (!ts.isCallExpression(child) || !ts.isIdentifier(child.expression)) return false;
    if (child.expression.text !== "requireHrAction") return false;
    const [options] = child.arguments;
    if (!options || !ts.isObjectLiteralExpression(options)) return false;
    return options.properties.some(
      (property) =>
        ts.isPropertyAssignment(property) &&
        ts.isIdentifier(property.name) &&
        property.name.text === "freshWithin" &&
        !(ts.isIdentifier(property.initializer) && property.initializer.text === "undefined") &&
        !ts.isVoidExpression(property.initializer) &&
        property.initializer.kind !== ts.SyntaxKind.NullKeyword,
    );
  });
}

type ExportedAction = { name: string; body: ts.Node | undefined };

/** Every value a file exports, with the code that defines it when the file holds it. */
function exportedActions(sf: ts.SourceFile): ExportedAction[] {
  const locals = new Map<string, ts.Node>();
  for (const statement of sf.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      locals.set(statement.name.text, statement);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) {
          locals.set(declaration.name.text, declaration.initializer ?? declaration);
        }
      }
    }
  }

  const exported: ExportedAction[] = [];
  for (const statement of sf.statements) {
    const isExported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
    if (ts.isFunctionDeclaration(statement) && isExported) {
      const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
      exported.push({
        name: statement.name?.text ?? (isDefault ? "default" : "anonymous"),
        body: statement,
      });
    } else if (ts.isVariableStatement(statement) && isExported) {
      for (const declaration of statement.declarationList.declarations) {
        exported.push({
          name: declaration.name.getText(sf),
          body: declaration.initializer ?? declaration,
        });
      }
    } else if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      const clause = statement.exportClause;
      if (!clause) {
        exported.push({ name: "*", body: undefined });
      } else if (ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          if (element.isTypeOnly) continue;
          const local = (element.propertyName ?? element.name).text;
          exported.push({
            name: element.name.text,
            body: statement.moduleSpecifier ? undefined : locals.get(local),
          });
        }
      } else {
        exported.push({ name: clause.name.text, body: undefined });
      }
    } else if (ts.isExportAssignment(statement)) {
      const expression = statement.expression;
      exported.push(
        ts.isIdentifier(expression)
          ? { name: expression.text, body: locals.get(expression.text) }
          : { name: "default", body: expression },
      );
    }
  }
  return exported;
}

/** The module specifiers a file imports or re-exports, statically or dynamically. */
function moduleReferences(sf: ts.SourceFile) {
  const statics: string[] = [];
  const reExports: string[] = [];
  const dynamics: (string | null)[] = [];
  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      statics.push(statement.moduleSpecifier.text);
    }
    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      reExports.push(statement.moduleSpecifier.text);
    }
  }
  for (const node of descendants(sf)) {
    if (!ts.isCallExpression(node)) continue;
    const dynamic =
      node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require");
    if (!dynamic) continue;
    const [argument] = node.arguments;
    dynamics.push(argument && ts.isStringLiteralLike(argument) ? argument.text : null);
  }
  return { statics, reExports, dynamics };
}

/** What is wrong with one file, if anything. */
export function actionViolations(
  file: string,
  source: string,
  plain: readonly string[] = plainActionNames,
): string[] {
  const sf = parse(file, source);
  const action = isServerActionFile(sf);
  const { statics, reExports, dynamics } = moduleReferences(sf);
  const dataImports = [...statics, ...reExports].filter((s) => dataAccess.test(s));
  const dynamicData = dynamics.some((s) => s !== null && dataAccess.test(s));
  const reachesData = file.startsWith("src/app/") && (dataImports.length > 0 || dynamicData);
  const inlineAction = descendants(sf).some(
    (node) =>
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)) &&
      node.body !== undefined &&
      ts.isBlock(node.body) &&
      node.body.statements.some((statement) => isDirective(statement, "use server")),
  );

  const found: string[] = [];
  if (inlineAction) found.push(`${file} declares a server action inside a function`);
  if (!action && !reachesData) return found;

  if (reExports.some((s) => dataAccess.test(s))) {
    found.push(`${file} re-exports the data layer`);
  }
  if (dynamicData) found.push(`${file} loads the data layer dynamically`);
  if (dynamics.some((s) => s === null)) found.push(`${file} loads a computed module`);

  const called = calledNames(sf);
  const onlyPasswordExpiry =
    !action &&
    !dynamicData &&
    dataImports.length > 0 &&
    dataImports.every((s) => passwordExpiryModule.test(s));
  const authorized = onlyPasswordExpiry
    ? called.has("passwordChangeGate")
    : helpers.some((helper) => called.has(helper));
  if (!authorized) found.push(`${file} does not start from a session helper`);

  if (action) {
    for (const { name, body } of exportedActions(sf)) {
      const kind = classifyAction(name, plain);
      if (kind === "unclassified") {
        found.push(`${file}: ${name} is neither a fresh nor a plain action`);
      } else if (kind === "fresh" && !(body && asksForFreshCode(body))) {
        found.push(`${file}: ${name} does not ask requireHrAction for a fresh code`);
      }
    }
  }
  return found;
}

describe("server actions and data-reading pages", () => {
  it("each start from a session helper, with a fresh code for sensitive changes", () => {
    const files = sourceFiles(join(root, "src"));
    const violations = files.flatMap((file) =>
      actionViolations(file, readFileSync(join(root, file), "utf8")),
    );
    expect(violations).toEqual([]);
  });

  it("scan the files they should: the password route is checked today", () => {
    const route = "src/app/auth/update-password/route.ts";
    const source = readFileSync(join(root, route), "utf8");
    expect(actionViolations(route, source)).toEqual([]);
    expect(actionViolations(route, source.replaceAll("passwordChangeGate(", "otherGate("))).toEqual(
      [`${route} does not start from a session helper`],
    );
  });

  it("lists no plain action that a prefix already makes fresh", () => {
    for (const name of plainActionNames) expect(classifyAction(name, [])).toBe("unclassified");
  });
});

describe("the action scan (fixtures)", () => {
  const actions = (body: string) =>
    `"use server";\n\nimport { requireHrAction, sensitiveChangeFreshSeconds } from "@/lib/auth/session";\n\n${body}`;
  const fresh = "await requireHrAction({ freshWithin: sensitiveChangeFreshSeconds });";
  const file = "src/app/admin/people/actions.ts";

  it.each([
    [
      "an action without a helper",
      file,
      '"use server";\nimport { peopleFor } from "@/lib/data/access/people";\n' +
        "export async function renameAction() { return peopleFor(); }\n",
      [
        `${file} does not start from a session helper`,
        `${file}: renameAction is neither a fresh nor a plain action`,
      ],
    ],
    [
      "a helper that is imported but never called",
      "src/app/admin/people/page.tsx",
      'import { requireHrAccess } from "@/lib/auth/session";\nimport { listPeople } from "@/lib/data/access/people";\n' +
        "// requireHrAccess() is called elsewhere\nexport default async function Page() { return listPeople(); }\n",
      ["src/app/admin/people/page.tsx does not start from a session helper"],
    ],
    [
      "a barrel re-export",
      "src/app/admin/data.ts",
      'export * from "@/lib/data/access/people";\nimport { requireHrAccess } from "@/lib/auth/session";\nrequireHrAccess();\n',
      ["src/app/admin/data.ts re-exports the data layer"],
    ],
    [
      "a dynamic import",
      "src/app/admin/page.tsx",
      'import { requireHrAccess } from "@/lib/auth/session";\nawait requireHrAccess();\nconst people = await import("@/lib/data/access/people");\n',
      ["src/app/admin/page.tsx loads the data layer dynamically"],
    ],
    [
      "a computed import",
      "src/app/admin/page.tsx",
      'import { requireHrAccess } from "@/lib/auth/session";\nimport { listPeople } from "@/lib/data/access/people";\nawait requireHrAccess(listPeople);\nconst name = "people";\nawait import' +
        "(`@/lib/data/access/${name}`);\n",
      ["src/app/admin/page.tsx loads a computed module"],
    ],
    [
      "a function declaring its own server action",
      "src/app/admin/people/page.tsx",
      'export default function Page() {\n  async function save() {\n    "use server";\n  }\n  return save;\n}\n',
      ["src/app/admin/people/page.tsx declares a server action inside a function"],
    ],
  ])("refuses %s", (_case, path, source, expected) => {
    expect(actionViolations(path, source)).toEqual(expected);
  });

  // The names T8b's actions use, in each export form the compiler allows.
  it.each([
    "terminateAction",
    "setRoleAction",
    "inviteAction",
    "disableAction",
    "enableAction",
    "changeManagerAction",
    "returnAction",
    "transferRootAction",
    "grantAction",
    "revokeAction",
    "TerminateAction",
    "setrole",
  ])("refuses %s without a fresh code, however it is exported", (name) => {
    const plainCall = "await requireHrAction();";
    for (const source of [
      `export async function ${name}() { ${plainCall} }\n`,
      `export const ${name} = async () => { ${plainCall} };\n`,
      `async function ${name}() { ${plainCall} }\nexport { ${name} };\n`,
      `async function local() { ${plainCall} }\nexport { local as ${name} };\n`,
      `async function ${name}() { ${plainCall} }\nexport default ${name};\n`,
    ]) {
      expect(actionViolations(file, actions(source)), source).toEqual([
        `${file}: ${name} does not ask requireHrAction for a fresh code`,
      ]);
    }
  });

  it.each([
    [
      "a comment naming freshWithin",
      `// requireHrAction({ freshWithin: 300 })\nawait requireHrAction();`,
    ],
    ["freshWithin set to undefined", "await requireHrAction({ freshWithin: undefined });"],
    ["freshWithin in another call", "await other({ freshWithin: 300 }); await requireHrAction();"],
  ])("does not take %s as a fresh code", (_case, body) => {
    expect(
      actionViolations(file, actions(`export async function terminateAction() {\n${body}\n}\n`)),
    ).toEqual([`${file}: terminateAction does not ask requireHrAction for a fresh code`]);
  });

  it("accepts fresh actions however they are exported", () => {
    const source = actions(
      `export async function terminateAction() { ${fresh} }\n` +
        `export const setRoleAction = async () => { ${fresh} };\n` +
        `async function invite() { ${fresh} }\nexport { invite, invite as inviteAction };\n` +
        `export default async function disableAction() { ${fresh} }\n`,
    );
    expect(actionViolations(file, source)).toEqual([]);
  });

  it("fails an unclassified action, and an anonymous default export, until listed as plain", () => {
    const source = actions(
      "export async function deactivateAction() { await requireHrAction(); }\n" +
        "export default async function () { await requireHrAction(); }\n",
    );
    expect(actionViolations(file, source)).toEqual([
      `${file}: deactivateAction is neither a fresh nor a plain action`,
      `${file}: default is neither a fresh nor a plain action`,
    ]);
    expect(actionViolations(file, source, ["deactivateAction", "default"])).toEqual([]);
  });

  it("fails an action re-exported from another module, whose body it cannot check", () => {
    const source = actions(
      'export { terminateAction } from "./elsewhere";\nawait requireHrAction();\n',
    );
    expect(actionViolations(file, source)).toEqual([
      `${file}: terminateAction does not ask requireHrAction for a fresh code`,
    ]);
  });

  it("covers every sensitive name the session documents", () => {
    const session = readFileSync(join(root, "src/lib/auth/session.ts"), "utf8");
    for (const name of freshActionPrefixes) expect(session).toContain(name);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
