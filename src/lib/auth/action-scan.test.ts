import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

/*
 * Every server action, and every page or route that reaches the data layer, starts from one of the
 * session's helpers, so nothing reads or changes data for a viewer the session has not authorized:
 * - a "use server" file, or a file under src/app that imports @/lib/data/access, must import
 *   requireHrAction, authorizeApiRequest, requireHrAccess or requireEmployeeAccess; the one
 *   exception is the password-expiry module, whose importer must use passwordChangeGate instead;
 * - none of them may re-export the data layer or load it with a dynamic import, which the import
 *   check below could not see through;
 * - a server action that changes someone's factors, role or permissions, known by its name, must
 *   call requireHrAction with freshWithin, so it needs a recent code.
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

/** Server action names that change someone's factors, role or permissions. */
export const sensitiveActionNames = [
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

const dataAccess =
  /["'`](?:@\/lib\/data\/access|(?:\.\.\/)+(?:lib\/)?data\/access)(?:\/[^"'`]*)?["'`]/;
const passwordExpiryModule = /["'`][^"'`]*data\/access\/password-expiry["'`]/;

const isServerActionFile = (source: string) => /^\s*["']use server["'];?/m.test(source);

/** The names a file imports from any module, without aliases. */
function importedNames(source: string): Set<string> {
  const names = new Set<string>();
  for (const match of source.matchAll(/\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from/g)) {
    for (const part of match[1].split(",")) {
      const name = part
        .replace(/^\s*type\s+/, "")
        .trim()
        .split(/\s+as\s+/)[0]
        ?.trim();
      if (name) names.add(name);
    }
  }
  return names;
}

/** Each exported function's name and its text, up to the next top-level export. */
function exportedFunctions(source: string): { name: string; body: string }[] {
  const starts = [
    ...source.matchAll(
      /^export\s+(?:async\s+function\s+|function\s+|const\s+)(\w+)|^export\s*\{[^}]*\bas\s+(\w+)/gm,
    ),
  ];
  return starts.map((match, index) => ({
    name: match[1] ?? match[2],
    body: source.slice(match.index, starts[index + 1]?.index ?? source.length),
  }));
}

/** What is wrong with one file, if anything. */
export function actionViolations(file: string, source: string): string[] {
  const action = isServerActionFile(source);
  const reachesData = file.startsWith("src/app/") && dataAccess.test(source);
  if (!action && !reachesData) return [];

  const found: string[] = [];
  if (/\bexport\s+(?:type\s+)?(?:\*|\{[^}]*\})\s*from\s*["'`][^"'`]*data\/access/.test(source)) {
    found.push(`${file} re-exports the data layer`);
  }
  if (/\b(?:import|require)\s*\(\s*["'`][^"'`]*data\/access/.test(source)) {
    found.push(`${file} loads the data layer dynamically`);
  }
  if (/\b(?:import|require)\s*\(\s*[^"'`\s)]/.test(source)) {
    found.push(`${file} loads a computed module`);
  }

  const names = importedNames(source);
  const onlyPasswordExpiry =
    reachesData &&
    [...source.matchAll(new RegExp(dataAccess.source, "g"))].every((match) =>
      passwordExpiryModule.test(match[0]),
    );
  const authorized = onlyPasswordExpiry
    ? names.has("passwordChangeGate")
    : helpers.some((helper) => names.has(helper));
  if (!authorized) found.push(`${file} does not start from a session helper`);

  if (action) {
    for (const { name, body } of exportedFunctions(source)) {
      if (!sensitiveActionNames.includes(name)) continue;
      if (!/\brequireHrAction\s*\(\s*\{[^}]*\bfreshWithin\b/.test(body)) {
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
    expect(dataAccess.test(source)).toBe(true);
    expect(actionViolations(route, source.replace("passwordChangeGate", "otherGate"))).toEqual([
      `${route} does not start from a session helper`,
    ]);
  });
});

describe("the action scan (fixtures)", () => {
  const action = (body: string) => `"use server";\n\n${body}`;

  it.each([
    [
      "an action without a helper",
      "src/app/admin/people/actions.ts",
      action(
        'import { peopleFor } from "@/lib/data/access/people";\n' +
          "export async function rename() { return peopleFor(); }\n",
      ),
      ["src/app/admin/people/actions.ts does not start from a session helper"],
    ],
    [
      "a barrel re-export",
      "src/app/admin/data.ts",
      'export * from "@/lib/data/access/people";\nimport { requireHrAccess } from "@/lib/auth/session";\n',
      ["src/app/admin/data.ts re-exports the data layer"],
    ],
    [
      "a dynamic import",
      "src/app/admin/page.tsx",
      'import { requireHrAccess } from "@/lib/auth/session";\nconst people = await import("@/lib/data/access/people");\nconst x = "@/lib/data/access/org";\n',
      ["src/app/admin/page.tsx loads the data layer dynamically"],
    ],
    [
      "a page reading data without a helper",
      "src/app/admin/people/page.tsx",
      'import { listPeople } from "@/lib/data/access/people";\nexport default async function Page() { return listPeople(); }\n',
      ["src/app/admin/people/page.tsx does not start from a session helper"],
    ],
    [
      "a sensitive action without freshWithin",
      "src/app/admin/people/actions.ts",
      action(
        'import { requireHrAction } from "@/lib/auth/session";\n' +
          "export async function setRole() {\n  const { capabilities } = await requireHrAction();\n}\n" +
          "export async function rename() {\n  const { capabilities } = await requireHrAction();\n}\n",
      ),
      ["src/app/admin/people/actions.ts: setRole does not ask requireHrAction for a fresh code"],
    ],
  ])("refuses %s", (_case, file, source, expected) => {
    expect(actionViolations(file, source)).toEqual(expected);
  });

  it("accepts a sensitive action that asks for a fresh code", () => {
    const source = action(
      'import { requireHrAction, sensitiveChangeFreshSeconds } from "@/lib/auth/session";\n' +
        "export async function terminate() {\n" +
        "  const result = await requireHrAction({ freshWithin: sensitiveChangeFreshSeconds });\n" +
        "}\n",
    );
    expect(actionViolations("src/app/admin/people/actions.ts", source)).toEqual([]);
  });

  it("covers every sensitive name the session documents", () => {
    const session = readFileSync(join(root, "src/lib/auth/session.ts"), "utf8");
    for (const name of sensitiveActionNames) expect(session).toContain(name);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
