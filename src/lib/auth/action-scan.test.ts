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
 *   must be listed in plainActionNames. An unclassified action fails;
 * - an action that calls a sensitive change (people-changes.ts's freshChanges, or
 *   request-changes.ts's requestFreshChanges) must ask for a code no older than that change
 *   allows, whatever its name: the change checks it again at run time;
 * - an action under src/app checks the post's origin in its first statement and awaits
 *   requireHrAction in its second, before it reads anything else; an action of the employee portal
 *   (src/app/(employee)) awaits requireEmployeeAccess there instead, or, for an action named in
 *   responseGateActions alone, authorizeApiRequest("employee") (the same decision, without a
 *   redirect), whose refusal it must return in its very next statement.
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

/**
 * Name prefixes of server actions that change someone's factors, role or permissions, or that
 * publish content every member reads.
 */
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
  "publish",
  // An FAQ has no draft: creating, editing or restoring one reaches members at once, and
  // confirming a review, merging and splitting are treated the same way.
  "createFaq",
  "editFaq",
  "restore",
  "confirmFaq",
  "merge",
  "split",
  // Answering a question group writes an FAQ members read at once and tells the people who asked.
  "answerGroup",
  // Rejecting an FAQ suggestion is read by the employee who sent it.
  "rejectSuggestion",
  // HR's request changes: a decision, skip or close is read by the requester and ends or moves on
  // their request, so each asks for a recent code, as other sensitive changes do.
  "decideHrStep",
  "skipManagerStep",
  "closeRequest",
];

/**
 * Exported server actions that change nothing about anyone's factors, role or permissions, so
 * need no recent code. A new action is added here or matches a prefix above; otherwise it fails.
 */
export const plainActionNames: readonly string[] = [
  // A member's own suggestion: it changes no FAQ until HR decides.
  "suggestChangeAction",
  "withdrawSuggestionAction",
  "createPersonAction",
  "updateDetailsAction",
  "updateOrganisationAction",
  "setLeaveAction",
  // Policy drafts and new policies are seen by HR alone until published.
  "createPolicyAction",
  "savePolicyDraftAction",
  "discardPolicyDraftAction",
  // A member's question, their answer to a possible match and whether an answer answered it:
  // their own words and their own question, nobody else's.
  "askAction",
  "settleAction",
  "markAction",
  // A member withdraws their own pending request; it ends only their request.
  "withdrawRequestAction",
  // A member's own draft: saving, discarding and submitting it change nothing about anyone else.
  "saveDraftAction",
  "discardDraftAction",
  // A manager's decision on a report's request: managers have no second factor (decision 8), and
  // the request service checks in its transaction that the requester reports to them now. An HR
  // member deciding as the requester's manager needs a recent code: decideManagerStep's window
  // makes the scan check that the action asks for it.
  "decideManagerStepAction",
  // Setting up an HR member's first authenticator: they hold no factor to prove, so the operator's
  // setup code stands in for a recent code, and the new factor reaches nothing until an operator
  // confirms it on the command line. Each works out the "enrol" gate again from a fresh session.
  "startEnrolmentAction",
  "verifyEnrolmentAction",
  // A member's own notices: marking one read changes nothing anyone else sees.
  "openNoticeAction",
  "markAllNoticesReadAction",
];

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

/** The seconds a window named by the session's shared constant stands for. */
const sharedWindows: Record<string, number> = { sensitiveChangeFreshSeconds: 300 };

/** The tables of sensitive changes' windows, by module. */
const windowTables = [
  { file: "src/lib/data/access/people-changes.ts", table: "freshChanges" },
  { file: "src/lib/data/access/request-changes.ts", table: "requestFreshChanges" },
] as const;

/**
 * The windows of the sensitive changes, read from a module's table (people-changes.ts's
 * freshChanges by default). A window is a number, or the session's shared constant.
 */
export function freshWindowsIn(
  source: string,
  { file, table: tableName }: (typeof windowTables)[number] = windowTables[0],
): Map<string, number> {
  const windows = new Map<string, number>();
  const sf = parse(file, source);
  for (const node of descendants(sf)) {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) continue;
    if (node.name.text !== tableName) continue;
    const table = descendants(node).find(ts.isObjectLiteralExpression);
    for (const property of table?.properties ?? []) {
      if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) continue;
      const value = property.initializer;
      if (ts.isNumericLiteral(value)) windows.set(property.name.text, Number(value.text));
      else if (ts.isIdentifier(value) && Object.hasOwn(sharedWindows, value.text)) {
        windows.set(property.name.text, sharedWindows[value.text]!);
      }
    }
  }
  return windows;
}

const freshWindows = new Map(
  windowTables.flatMap((table) => [
    ...freshWindowsIn(readFileSync(join(root, table.file), "utf8"), table),
  ]),
);

/** The freshWithin an action asks requireHrAction for, in seconds, when the scan can tell. */
function askedWindow(node: ts.Node, windows: Map<string, number>): number | null {
  for (const child of descendants(node)) {
    if (!ts.isCallExpression(child) || !ts.isIdentifier(child.expression)) continue;
    if (child.expression.text !== "requireHrAction") continue;
    const [options] = child.arguments;
    if (!options || !ts.isObjectLiteralExpression(options)) continue;
    for (const property of options.properties) {
      if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) continue;
      if (property.name.text !== "freshWithin") continue;
      const value = property.initializer;
      if (ts.isNumericLiteral(value)) return Number(value.text);
      if (ts.isIdentifier(value) && Object.hasOwn(sharedWindows, value.text)) {
        return sharedWindows[value.text]!;
      }
      if (
        ts.isPropertyAccessExpression(value) &&
        ts.isIdentifier(value.expression) &&
        windowTables.some(({ table }) => table === (value.expression as ts.Identifier).text)
      ) {
        return windows.get(value.name.text) ?? null;
      }
    }
  }
  return null;
}

/**
 * Employee-portal actions that ask the session through authorizeApiRequest("employee") instead of
 * requireEmployeeAccess: the same decision, answered rather than redirected, so a long form keeps
 * what was typed when the session has ended. Each returns the refusal in its next statement,
 * without touching its arguments, so before the form is read; every other employee action
 * redirects as before. Each entry names the file and the action together, so the same name in
 * another file is not let through.
 */
export const responseGateActions: readonly string[] = [
  "src/app/(employee)/faq/[id]/actions.ts#suggestChangeAction",
];

/** The names of a function's parameters, when `node` is a function. */
function parameterNames(node: ts.Node | undefined): Set<string> {
  const names = new Set<string>();
  if (
    node &&
    (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node))
  ) {
    for (const parameter of node.parameters) {
      if (ts.isIdentifier(parameter.name)) names.add(parameter.name.text);
    }
  }
  return names;
}

/** Whether `node` mentions any of `names`. */
function mentions(node: ts.Node, names: Set<string>): boolean {
  if (ts.isIdentifier(node) && names.has(node.text)) return true;
  return ts.forEachChild(node, (child) => mentions(child, names) || undefined) ?? false;
}

/**
 * Whether `second` and `third` are `const x = await authorizeApiRequest("employee")` followed by
 * `if (x.response) return ...`, whose return mentions none of the action's parameters: the refusal
 * returned before the form is read or anything else happens.
 */
function returnsEmployeeRefusal(
  second: ts.Statement,
  third: ts.Statement | undefined,
  parameters: Set<string>,
): boolean {
  if (!ts.isVariableStatement(second)) return false;
  const [declaration, ...others] = second.declarationList.declarations;
  if (!declaration || others.length > 0 || !ts.isIdentifier(declaration.name)) return false;
  const init = declaration.initializer;
  if (
    !init ||
    !ts.isAwaitExpression(init) ||
    !ts.isCallExpression(init.expression) ||
    !ts.isIdentifier(init.expression.expression) ||
    init.expression.expression.text !== "authorizeApiRequest" ||
    init.expression.arguments.length !== 1 ||
    !ts.isStringLiteral(init.expression.arguments[0]!) ||
    (init.expression.arguments[0] as ts.StringLiteral).text !== "employee"
  ) {
    return false;
  }
  if (!third || !ts.isIfStatement(third) || third.elseStatement) return false;
  const test = third.expression;
  const then = third.thenStatement;
  const returned = ts.isReturnStatement(then)
    ? then
    : ts.isBlock(then) && then.statements.length === 1 && ts.isReturnStatement(then.statements[0]!)
      ? then.statements[0]
      : undefined;
  return (
    returned !== undefined &&
    !mentions(returned, parameters) &&
    ts.isPropertyAccessExpression(test) &&
    ts.isIdentifier(test.expression) &&
    test.expression.text === declaration.name.text &&
    test.name.text === "response"
  );
}

/** The session check an action under src/app must await second: the employee portal's, or HR's. */
/** The authenticator setup page's actions serve a member with no factor yet, through their own gate. */
const enrolActions = "src/app/auth/enrol/";

const sessionGateFor = (file: string) =>
  file.startsWith(enrolActions)
    ? "enrolmentContext"
    : file.startsWith("src/app/(employee)/")
      ? "requireEmployeeAccess"
      : "requireHrAction";

/** The statements of a function's body, when `node` is a function with a block body. */
function bodyStatements(node: ts.Node | undefined): readonly ts.Statement[] | null {
  if (!node) return null;
  if (
    (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) &&
    node.body &&
    ts.isBlock(node.body)
  ) {
    return node.body.statements;
  }
  return null;
}

/** Whether `statement` awaits a call of `name` anywhere in it. */
const awaitsCall = (statement: ts.Statement | undefined, name: string) =>
  statement !== undefined &&
  descendants(statement).some(
    (child) =>
      ts.isAwaitExpression(child) &&
      ts.isCallExpression(child.expression) &&
      ts.isIdentifier(child.expression.expression) &&
      child.expression.expression.text === name,
  );

/** What is wrong with one file, if anything. */
export function actionViolations(
  file: string,
  source: string,
  plain: readonly string[] = plainActionNames,
  windows: Map<string, number> = freshWindows,
  responseGates: readonly string[] = responseGateActions,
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
    : helpers.some((helper) => called.has(helper)) ||
      (file.startsWith(enrolActions) && called.has("enrolmentContext"));
  if (!authorized) found.push(`${file} does not start from a session helper`);

  if (action) {
    for (const { name, body } of exportedActions(sf)) {
      const kind = classifyAction(name, plain);
      if (kind === "unclassified") {
        found.push(`${file}: ${name} is neither a fresh nor a plain action`);
      } else if (kind === "fresh" && !(body && asksForFreshCode(body))) {
        found.push(`${file}: ${name} does not ask requireHrAction for a fresh code`);
      }
      const sensitive = body ? [...calledNames(body)].filter((call) => windows.has(call)) : [];
      if (sensitive.length > 0 && body) {
        const needed = Math.min(...sensitive.map((call) => windows.get(call)!));
        const asked = askedWindow(body, windows);
        if (asked === null || asked > needed) {
          found.push(
            `${file}: ${name} asks for no code as recent as ${sensitive.join(", ")} needs`,
          );
        }
      }
      if (file.startsWith("src/app/")) {
        const statements = bodyStatements(body);
        const [first, second, third] = statements ?? [];
        const answered =
          file.startsWith("src/app/(employee)/") &&
          responseGates.includes(`${file}#${name}`) &&
          second !== undefined &&
          returnsEmployeeRefusal(second, third, parameterNames(body));
        if (
          !statements ||
          !first ||
          !ts.isIfStatement(first) ||
          !awaitsCall(first, "sameOriginAction") ||
          !second ||
          !ts.isVariableStatement(second) ||
          !(answered || awaitsCall(second, sessionGateFor(file)))
        ) {
          found.push(`${file}: ${name} does not check the origin, then the session, first`);
        }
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
  // Outside src/app, so these fixtures check naming alone; the statement order has its own below.
  const file = "src/lib/people/actions.ts";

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

  // The names the HR people actions use, in each export form the compiler allows.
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

  const appFile = "src/app/admin/people/actions.ts";
  const ordered = (name: string, gate: string, call: string) =>
    actions(
      `export async function ${name}(_p: unknown, form: FormData) {\n` +
        "  if (!(await sameOriginAction())) return refused;\n" +
        `  const gate = await requireHrAction(${gate});\n` +
        `  return ${call};\n}\n`,
    );
  const windows = new Map([
    ["terminate", 300],
    ["transferRoot", 60],
  ]);

  it("reads the windows of the sensitive changes from their module", () => {
    const table = freshWindowsIn(
      readFileSync(join(root, "src/lib/data/access/people-changes.ts"), "utf8"),
    );
    expect(Object.fromEntries(table)).toEqual({
      changeManager: 300,
      terminate: 300,
      returnPerson: 300,
      transferRoot: 60,
      setRole: 300,
      invite: 300,
      disable: 300,
      enable: 60,
    });
  });

  it("accepts an action that checks the origin, then the session, then changes", () => {
    const source = ordered(
      "terminateAction",
      "{ freshWithin: freshChanges.terminate }",
      "terminate(gate.proof, gate.capabilities)",
    );
    expect(actionViolations(appFile, source, [], windows)).toEqual([]);
  });

  it.each([
    [
      "the session before the origin",
      actions(
        "export async function setLeaveAction() {\n" +
          "  const gate = await requireHrAction();\n" +
          "  if (!(await sameOriginAction())) return refused;\n}\n",
      ),
    ],
    [
      "no origin check",
      actions(
        "export async function setLeaveAction() {\n  const gate = await requireHrAction();\n}\n",
      ),
    ],
    [
      "the form read before the session",
      actions(
        "export async function setLeaveAction(_p: unknown, form: FormData) {\n" +
          "  if (!(await sameOriginAction())) return refused;\n" +
          '  const id = form.get("id");\n' +
          "  const gate = await requireHrAction();\n}\n",
      ),
    ],
  ])("refuses an action with %s", (_case, source) => {
    expect(actionViolations(appFile, source, ["setLeaveAction"], windows)).toEqual([
      `${appFile}: setLeaveAction does not check the origin, then the session, first`,
    ]);
  });

  it("asks an employee-portal action for the member's session, and an HR action for HR's", () => {
    const employeeFile = "src/app/(employee)/chat/actions.ts";
    const gated = (gate: string) =>
      actions(
        "export async function askAction() {\n" +
          "  if (!(await sameOriginAction())) return refused;\n" +
          `  const viewer = await ${gate}();\n}\n`,
      );
    expect(actionViolations(employeeFile, gated("requireEmployeeAccess"), ["askAction"])).toEqual(
      [],
    );
    for (const [file, gate] of [
      [employeeFile, "requireHrAction"],
      [appFile, "requireEmployeeAccess"],
    ]) {
      expect(actionViolations(file!, gated(gate!), ["askAction"])).toEqual([
        `${file}: askAction does not check the origin, then the session, first`,
      ]);
    }
  });

  it("lets only a named employee action answer its session refusal, returned at once", () => {
    const employeeFile = "src/app/(employee)/faq/[id]/actions.ts";
    const action = (gate: string, check: string) =>
      actions(
        "export async function sendAction(_p: unknown, form: FormData) {\n" +
          "  if (!(await sameOriginAction())) return refused;\n" +
          `  const gate = await ${gate};\n` +
          check +
          '  return send(gate.viewer.capabilities, form.get("x"));\n}\n',
      );
    const answered = action('authorizeApiRequest("employee")', "  if (gate.response) return no;\n");
    const violation = [
      `${employeeFile}: sendAction does not check the origin, then the session, first`,
    ];
    const scan = (file: string, source: string, gates = [`${employeeFile}#sendAction`]) =>
      actionViolations(file, source, ["sendAction"], freshWindows, gates);
    expect(scan(employeeFile, answered)).toEqual([]);
    expect(
      scan(
        employeeFile,
        action('authorizeApiRequest("employee")', "  if (gate.response) {\n    return no;\n  }\n"),
      ),
    ).toEqual([]);
    // Not named, named for another file, outside the employee portal, HR's decision, or a
    // refusal ignored or read late.
    expect(scan(employeeFile, answered, [])).toEqual(violation);
    expect(scan(employeeFile, answered, ["sendAction"])).toEqual(violation);
    const otherFile = "src/app/(employee)/questions/actions.ts";
    expect(scan(otherFile, answered)).toEqual([
      `${otherFile}: sendAction does not check the origin, then the session, first`,
    ]);
    expect(scan("src/app/admin/x/actions.ts", answered)).toEqual([
      "src/app/admin/x/actions.ts: sendAction does not check the origin, then the session, first",
    ]);
    for (const source of [
      action('authorizeApiRequest("hr")', "  if (gate.response) return no;\n"),
      action("authorizeApiRequest(area)", "  if (gate.response) return no;\n"),
      action('authorizeApiRequest("employee")', ""),
      action('authorizeApiRequest("employee")', "  if (gate.viewer) return no;\n"),
      action('authorizeApiRequest("employee")', "  if (gate.response) log(gate);\n"),
      action(
        'authorizeApiRequest("employee")',
        '  if (gate.response) { form.get("x"); return no; }\n',
      ),
      action('authorizeApiRequest("employee")', "  if (gate.response) return no;\n  else go();\n"),
      action(
        'authorizeApiRequest("employee")',
        '  if (gate.response) return refuse(form.get("x"));\n',
      ),
      action(
        'authorizeApiRequest("employee")',
        "  if (gate.response) {\n    return refuse(_p);\n  }\n",
      ),
      action(
        'authorizeApiRequest("employee")',
        '  const x = form.get("x");\n  if (gate.response) return no;\n',
      ),
    ]) {
      expect(scan(employeeFile, source), source).toEqual(violation);
    }
    // Only the suggestion form answers this way; every other employee action still redirects.
    expect(responseGateActions).toEqual([
      "src/app/(employee)/faq/[id]/actions.ts#suggestChangeAction",
    ]);
  });

  it.each([
    ["a plain name calling a sensitive change", "renameAction", "{}", "terminate(gate)"],
    [
      "a window longer than the change allows",
      "transferRootAction",
      "{ freshWithin: freshChanges.terminate }",
      "transferRoot(gate.proof)",
    ],
    [
      "a numeric window longer than the change allows",
      "transferRootAction",
      "{ freshWithin: 300 }",
      "transferRoot(gate.proof)",
    ],
  ])("refuses %s", (_case, name, gate, call) => {
    const found = actionViolations(appFile, ordered(name, gate, call), ["renameAction"], windows);
    expect(found).toContain(
      `${appFile}: ${name} asks for no code as recent as ${call.split("(")[0]} needs`,
    );
  });

  it("reads the windows of HR's request changes from request-changes.ts", () => {
    const table = freshWindowsIn(
      readFileSync(join(root, "src/lib/data/access/request-changes.ts"), "utf8"),
      windowTables[1],
    );
    expect(Object.fromEntries(table)).toEqual({
      decideManagerStep: 300,
      decideHrStep: 300,
      skipManagerStep: 300,
      closeRequest: 300,
    });
    for (const name of ["decideHrStepAction", "skipManagerStepAction", "closeRequestAction"]) {
      expect(classifyAction(name)).toBe("fresh");
    }
    expect(classifyAction("decideManagerStepAction")).toBe("plain");
  });

  it("requires the manager's decision to ask for the code an HR member needs", () => {
    // A plain manager decides with no code, so the action is plain; an HR member deciding as the
    // requester's manager needs one, and the change's window holds the action to asking for it.
    const file = "src/app/(employee)/approvals/actions.ts";
    const source = readFileSync(join(root, file), "utf8");
    expect(actionViolations(file, source)).toEqual([]);
    expect(actionViolations(file, source.replaceAll("requireHrAction(", "otherGate("))).toContain(
      `${file}: decideManagerStepAction asks for no code as recent as decideManagerStep needs`,
    );
  });

  it("covers every sensitive name the session documents", () => {
    const session = readFileSync(join(root, "src/lib/auth/session.ts"), "utf8");
    for (const name of freshActionPrefixes) expect(session).toContain(name);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
