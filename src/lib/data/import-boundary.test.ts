import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";

import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

const root = process.cwd();
const toPosix = (path: string) => path.split(sep).join("/");

function codeFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return codeFiles(path);
    return /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name) ? [path] : [];
  });
}

const rootConfigFiles = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.(ts|mts|cts|js|mjs|cjs)$/.test(entry.name))
  .map((entry) => join(root, entry.name));

const scannedFiles = [
  ...codeFiles(join(root, "src")),
  ...codeFiles(join(root, "tests")),
  ...codeFiles(join(root, "scripts")),
  ...rootConfigFiles,
].map((path) => toPosix(relative(root, path)));

// Static imports and re-exports, side-effect imports, dynamic imports and require calls, with any
// quote style.
const specifierPattern =
  /(?:\bfrom\s*|\bimport\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)(["'`])([^"'`]+)\1/g;

function importedSpecifiers(source: string): string[] {
  return [...source.matchAll(specifierPattern)].map((match) => match[2]);
}

// import() or require() whose specifier is not one plain string literal, so the target cannot be
// checked: a variable, an expression or a template with ${...}.
const computedLoadPattern = /\b(?:import|require)\s*\(\s*(?!(["'])[^"'`]*\1\s*\)|`[^`$]*`\s*\))/g;

// Comments may mention import() or require() in prose. A "//" preceded by ":" (a URL) is kept.
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function computedLoads(source: string): string[] {
  return [...withoutComments(source).matchAll(computedLoadPattern)].map((match) => match[0]);
}

/**
 * Resolves an import of the data module to its normalised path below src/lib/data, or null.
 * "." and ".." segments, backslashes, file extensions and a trailing /index are resolved first,
 * so every spelling of the same module reaches the same verdict.
 */
function dataTarget(file: string, specifier: string): string | null {
  const written = specifier.replace(/\\/g, "/");
  let target: string;
  if (written.startsWith("@/")) {
    target = posix.normalize(`src/${written.slice(2)}`);
  } else if (written.startsWith(".")) {
    target = toPosix(relative(root, resolve(root, dirname(file), written)));
  } else {
    return null;
  }
  target = target
    .replace(/\/+$/, "")
    .replace(/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, "")
    .replace(/(^|\/)index$/, "");
  if (target === "src/lib/data") return "";
  return target.startsWith("src/lib/data/") ? target.slice("src/lib/data/".length) : null;
}

const isDriver = (specifier: string) => specifier === "mongodb" || specifier.startsWith("mongodb/");

const driverTypes = /\b(Db|MongoClient|Collection|ClientSession)\b/;

function localNames(clause: string): string[] {
  const names: string[] = [];
  const named = clause.match(/\{([^}]*)\}/);
  for (const part of named ? named[1].split(",") : []) {
    const name = part
      .replace(/^\s*type\s+/, "")
      .trim()
      .split(/\s+as\s+/)
      .pop()
      ?.trim();
    if (name) names.push(name);
  }
  const outside = clause.replace(/\{[^}]*\}/, "").replace(/^\s*type\s+/, "");
  const namespace = outside.match(/\*\s*as\s+(\w+)/);
  if (namespace) names.push(namespace[1]);
  const defaultName = outside.match(/^\s*(\w+)/);
  if (defaultName) names.push(defaultName[1]);
  return names;
}

/**
 * Access modules may use the internal modules but must not pass on what they import from them or
 * from the driver: no "export ... from" of either, no re-export of an imported binding, and no
 * exported signature typed with a driver handle. A scan cannot see a handle passed on inside an
 * object, through an intermediate variable or through an inferred return type; the lint rule in
 * eslint.config.mjs covers the same forms, and the database roles stay the layer underneath.
 */
function accessExportViolations(file: string, source: string): string[] {
  const found: string[] = [];
  const isInternal = (specifier: string) =>
    isDriver(specifier) || (dataTarget(file, specifier) ?? "").startsWith("internal");

  for (const match of source.matchAll(
    /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*(["'`])([^"'`]+)\1/g,
  )) {
    if (isInternal(match[2])) found.push(`${file} re-exports ${match[2]}`);
  }

  const imported = new Set<string>();
  for (const match of source.matchAll(/\bimport\s+([^;]*?)\s+from\s*(["'`])([^"'`]+)\2/g)) {
    if (isInternal(match[3])) for (const name of localNames(match[1])) imported.add(name);
  }

  for (const match of source.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}(?!\s*from)/g)) {
    for (const part of match[1].split(",")) {
      const local = part
        .replace(/^\s*type\s+/, "")
        .trim()
        .split(/\s+as\s+/)[0]
        ?.trim();
      if (local && imported.has(local)) found.push(`${file} re-exports ${local}`);
    }
  }
  for (const match of source.matchAll(
    /\bexport\s+(?:default\s+|(?:const|let|var)\s+\w+\s*(?::[^=]+)?=\s*)(\w+)\s*;/g,
  )) {
    if (imported.has(match[1])) found.push(`${file} exports ${match[1]}`);
  }

  const typedExports = [
    /\bexport\s+(?:async\s+)?function\s*\w*\s*(?:<[^>]*>)?\([^)]*\)\s*:\s*([^{]+)\{/g,
    /\bexport\s+(?:const|let|var)\s+\w+\s*:\s*([^=]+)=/g,
    /\bexport\s+(?:const|let|var)\s+\w+\s*=\s*(?:async\s*)?\([^)]*\)\s*:\s*([^=]+)=>/g,
  ];
  for (const pattern of typedExports) {
    for (const match of source.matchAll(pattern)) {
      if (driverTypes.test(match[1])) found.push(`${file} exports a driver handle: ${match[0]}`);
    }
  }

  return found;
}

function violationsIn(file: string, source: string): string[] {
  const inData = file.startsWith("src/lib/data/");
  const inDataTests = file.startsWith("tests/data/");
  const inScripts = file.startsWith("scripts/");

  if (file.startsWith("src/lib/data/access/")) return accessExportViolations(file, source);

  const computed = inData
    ? []
    : computedLoads(source).map((load) => `${file} loads a computed specifier: ${load}`);

  return computed.concat(
    importedSpecifiers(source).flatMap((specifier) => {
      if (isDriver(specifier)) return inData ? [] : [`${file} imports ${specifier}`];

      const target = dataTarget(file, specifier);
      if (target === null || inData || inDataTests) return [];
      // The matcher takes bands and guards from its caller; the application asks through
      // access/ask, which always uses the frozen ones.
      if (target === "access/matching" && file.startsWith("src/")) {
        return [`${file} imports the matcher; it asks through access/ask`];
      }
      if (target === "access" || target.startsWith("access/")) return [];
      if (inScripts && target === "internal/setup") return [];
      // The integration helpers terminate a person through the people service (eslint.config.mjs).
      if (
        file === "tests/integration/support.ts" &&
        target === "internal/privileged/people-service"
      ) {
        return [];
      }
      // The session resolves the verified user's capabilities (eslint.config.mjs).
      if (file === "src/lib/auth/session.ts" && target === "internal/policy") {
        return [];
      }
      // The account-states suite reads memberships as the application does (eslint.config.mjs).
      if (
        file === "tests/integration/account-states.test.ts" &&
        (target === "internal/policy" || target === "internal/client")
      ) {
        return [];
      }
      // The provisioning command line is the provisioner's one importer (eslint.config.mjs).
      if (
        file === "src/lib/auth/provisioning.ts" &&
        target === "internal/provisioner/provisioner"
      ) {
        return [];
      }
      return [`${file} imports internal data module ${specifier}`];
    }),
  );
}

const violations = (file: string) => violationsIn(file, readFileSync(join(root, file), "utf8"));

// Spellings that all reach an internal module, and must all be refused by both guards.
const internalSpellings: [file: string, specifier: string][] = [
  // Suffixed spellings resolve to the same module.
  ["src/app/example/route.ts", "@/lib/data/internal/client.mts"],
  ["src/app/example/route.ts", "@/lib/data/internal/migrations/index.ts"],
  ["src/app/example/route.ts", "../../lib/data/internal/client.ts"],
  ["src/app/example/route.ts", "@/lib/data/access/../internal/client"],
  ["src/app/example/route.ts", "@/lib/data/access/./../internal/client"],
  ["src/app/example/route.ts", "@/lib/data/./internal/client"],
  ["src/app/example/route.ts", "@/lib/auth/../data/internal/client"],
  ["src/app/example/route.ts", "@/lib/data/internal/client.ts"],
  ["src/app/example/route.ts", "@/lib/data/internal/client/index"],
  ["src/app/example/route.ts", "@/lib/data/index"],
  ["src/app/example/route.ts", "@\\lib\\data\\internal\\client"],
  ["src/app/example/route.ts", "../../lib/data/internal/client"],
  ["src/app/example/route.ts", "../../lib/data/access/../internal/client"],
  ["src/app/example/route.ts", "../../lib/auth/../data/internal/client"],
  ["src/app/example/route.ts", "..\\..\\lib\\data\\internal\\client"],
  ["src/lib/auth/example.ts", "../data/access/../internal/client"],
  ["scripts/example.ts", "../src/lib/data/internal/setup/../client"],
];

// Dynamic loads from application code that both guards must refuse.
const dynamicLoads: [file: string, code: string][] = [
  ["src/app/example/route.ts", 'const data = await import("@/lib/data/internal/client.ts");'],
  ["src/app/example/route.ts", 'const data = require("mongodb/lib/index.js");'],
  ["src/app/example/route.ts", "const data = await import(`@/lib/data/internal/client`);"],
  ["src/app/example/route.ts", "const data = await import(`@/lib/data/${name}/client`);"],
  ["src/app/example/route.ts", "const data = await import(modulePath);"],
  ["src/app/example/route.ts", 'const data = await import("@/lib/data/" + "internal/client");'],
  ["src/app/example/route.ts", 'const data = await import("@/lib/data/internal/client");'],
  ["src/app/example/route.ts", "const data = require(modulePath);"],
  ["src/app/example/route.ts", 'const data = require("mongodb");'],
];

// Access modules that hand on the raw client or a driver handle; both guards must refuse them.
const leakingAccessModules: [code: string][] = [
  ['export { getDatabase } from "../internal/client";'],
  ['export * from "../internal/client";'],
  ['export { getDatabase as database } from "@/lib/data/internal/client";'],
  ['export { MongoClient } from "mongodb";'],
  ['export type { Db } from "mongodb";'],
  ['import { getDatabase } from "../internal/client";\nexport { getDatabase };'],
  ['import { getDatabase } from "../internal/client";\nexport default getDatabase;'],
  ['import { getDatabase } from "../internal/client";\nexport const database = getDatabase;'],
  [
    'import type { Db } from "mongodb";\nimport { getDatabase } from "../internal/client";\n' +
      "export function raw(): Db {\n  return getDatabase();\n}",
  ],
  [
    'import type { Collection } from "mongodb";\nimport { getDatabase } from "../internal/client";\n' +
      'export async function items(): Promise<Collection> {\n  return getDatabase().collection("exampleItems");\n}',
  ],
  [
    'import type { Db } from "mongodb";\nimport { getDatabase } from "../internal/client";\n' +
      "export const raw = (): Db => getDatabase();",
  ],
];

// An access module that uses the client internally and exports only scoped results.
const scopedAccessModule = [
  'import { getDatabase } from "../internal/client";',
  "",
  "export async function listTitles(): Promise<string[]> {",
  '  const items = await getDatabase().collection("exampleItems").find({}).toArray();',
  "  return items.map((item) => String(item.title));",
  "}",
].join("\n");

// Spellings of the access modules that both guards must accept.
const accessSpellings: [file: string, specifier: string][] = [
  ["src/app/example/route.ts", "@/lib/data/access/requests"],
  ["src/app/example/route.ts", "@/lib/data/access/requests.ts"],
  ["src/app/example/route.ts", "@/lib/data/access"],
  ["src/app/example/route.ts", "../../lib/data/access/requests"],
  ["src/lib/auth/example.ts", "../data/access/requests"],
];

describe("data access boundary", () => {
  // The form and request collections are read only through these access modules. The files that
  // define the collections may name them too; each later writer adds its own entry with its task.
  const requestCollectionNames = [
    "forms",
    "formVersions",
    "requestDrafts",
    "requestRecords",
    "requestAnswers",
    "requestDecisions",
    "requestNotes",
    "requests",
    "dailyCounts",
    "requestEvents",
  ];
  const mayNameRequestCollections = [
    "src/lib/data/access/forms.ts",
    "src/lib/data/access/requests.ts",
    // An FAQ's form link: the active form, its current version and audiences, read for the viewer.
    "src/lib/data/access/faqs.ts",
    // The approvals queues and a request opened for a decision, read for the viewer.
    "src/lib/data/access/approvals.ts",
    "src/lib/data/internal/privileged/request-service.ts",
    "src/lib/data/internal/retention.ts",
    "src/lib/data/internal/privileged/transaction.ts",
    "src/lib/data/internal/reconcile-requests.ts",
    "src/lib/data/internal/collections.ts",
    "src/lib/data/internal/migrations/0023-forms-and-requests.ts",
    // Replaces the requests' queue index; it reads no request.
    "src/lib/data/internal/migrations/0025-request-queue-index.ts",
    // Names the request outbox only as one the notifier's state may point into; it reads none.
    "src/lib/data/internal/migrations/0027-notifications.ts",
    // Widens the request outbox's validator and indexes its time; it reads no event.
    "src/lib/data/internal/migrations/0028-step-decided-outcome.ts",
    "src/lib/data/internal/security/roles.ts",
    // The form publisher, the only writer of forms.
    "src/lib/data/internal/privileged/form-publisher.ts",
  ];
  // The notifier's folder reads requests and follows the request outbox.
  const notifierFolder = "src/lib/data/internal/notifier/";
  const mayNameRequestCollection = (path: string) =>
    mayNameRequestCollections.includes(path) || path.startsWith(notifierFolder);
  const namesRequestCollection = (source: string) =>
    requestCollectionNames.some((name) =>
      new RegExp(`collections\\.${name}\\b|["'\`]${name}["'\`]`).test(source),
    );

  it("lets only the form and request access modules name the form and request collections", () => {
    const naming = scannedFiles
      .filter((path) => path.startsWith("src/") && !/\.test\.tsx?$/.test(path))
      .filter((path) => namesRequestCollection(readFileSync(join(root, path), "utf8")));
    expect(naming.filter((path) => !mayNameRequestCollection(path))).toEqual([]);
    // The scan sees the names where they are defined, so it is not blind.
    expect(naming).toContain("src/lib/data/internal/collections.ts");
  });

  // Notices, the notifier's state, the question and suggestion outboxes, suggestions and the
  // access log are named only by these modules, registered before they are written so that each
  // later task changes nothing here. The notifier's whole folder counts as one.
  const noticeCollectionNames = [
    "notifications",
    "notificationReads",
    "notifierState",
    "retentionState",
    "questionEvents",
    "faqSuggestions",
    "faqSuggestionTexts",
    "faqSuggestionWithdrawals",
    "suggestionCounts",
    "suggestionEvents",
    "accessEvents",
  ];
  const mayNameNoticeCollections = [
    "src/lib/data/access/notifications.ts",
    "src/lib/data/access/suggestions.ts",
    "src/lib/data/access/suggestion-changes.ts",
    "src/lib/data/access/inbox.ts",
    "src/lib/data/internal/privileged/notification-service.ts",
    "src/lib/data/internal/privileged/suggestion-service.ts",
    "src/lib/data/internal/privileged/access-log.ts",
    "src/lib/data/internal/privileged/resolve-group.ts",
    // The "Viewed by" tab reads the access log here, merging repeats when read.
    "src/lib/data/access/audit.ts",
    // Answering a group and deciding a suggestion write the question and suggestion outboxes
    // through the transaction's handles.
    "src/lib/data/internal/privileged/content-service.ts",
    "src/lib/data/internal/privileged/transaction.ts",
    // The retention command removes outbox events the notifier has passed, and records it.
    "src/lib/data/internal/retention.ts",
    "src/lib/data/internal/collections.ts",
    "src/lib/data/internal/security/roles.ts",
    "src/lib/data/internal/migrations/0027-notifications.ts",
    "src/lib/data/internal/migrations/0029-suggestions-and-access-events.ts",
  ];
  const mayNameNoticeCollection = (path: string) =>
    mayNameNoticeCollections.includes(path) || path.startsWith(notifierFolder);
  const namesNoticeCollection = (source: string) =>
    noticeCollectionNames.some((name) =>
      new RegExp(`collections\\.${name}\\b|["'\`]${name}["'\`]`).test(source),
    );

  it("lets only the registered modules name the notice, suggestion and access-log collections", () => {
    const naming = scannedFiles
      .filter((path) => path.startsWith("src/") && !/\.test\.tsx?$/.test(path))
      .filter((path) => namesNoticeCollection(readFileSync(join(root, path), "utf8")));
    expect(naming.filter((path) => !mayNameNoticeCollection(path))).toEqual([]);
    expect(naming).toContain("src/lib/data/internal/collections.ts");
  });

  it("would catch another module naming a notice collection, and keeps the notifier's folder exact (fixture)", () => {
    expect(namesNoticeCollection("db.collection(collections.accessEvents)")).toBe(true);
    expect(namesNoticeCollection('db.collection("notificationReads")')).toBe(true);
    expect(namesNoticeCollection('href="/notifications"')).toBe(false);
    expect(mayNameNoticeCollection("src/lib/data/internal/notifier/worker.ts")).toBe(true);
    expect(mayNameNoticeCollection("src/lib/data/internal/notifierx.ts")).toBe(false);
    expect(mayNameNoticeCollection("src/lib/data/access/audit.ts")).toBe(true);
    expect(mayNameNoticeCollection("src/lib/data/access/people.ts")).toBe(false);
    expect(mayNameRequestCollection("src/lib/data/internal/notifier/recipients.ts")).toBe(true);
    expect(mayNameRequestCollection("src/lib/data/internal/notifier-x.ts")).toBe(false);
  });

  it("would catch another module naming a request collection (fixture)", () => {
    expect(namesRequestCollection("db.collection(collections.requestAnswers)")).toBe(true);
    expect(namesRequestCollection('db.collection("requestNotes")')).toBe(true);
    expect(namesRequestCollection("const requestsCount = 1;")).toBe(false);
  });

  it("scans the application, test, script and configuration files", () => {
    expect(scannedFiles.length).toBeGreaterThan(40);
    expect(scannedFiles).toContain("src/lib/data/internal/connection.ts");
    expect(scannedFiles).toContain("eslint.config.mjs");
  });

  it("recognises every import form it is meant to catch", () => {
    const source = [
      'import { MongoClient } from "mongodb";',
      'import type { Db } from "mongodb";',
      'export { ObjectId } from "mongodb";',
      'import "mongodb/lib/index.js";',
      'const driver = await import("mongodb");',
      'const legacy = require("mongodb");',
    ].join("\n");
    expect(importedSpecifiers(source)).toEqual([
      "mongodb",
      "mongodb",
      "mongodb",
      "mongodb/lib/index.js",
      "mongodb",
      "mongodb",
    ]);
  });

  it("finds the driver imports inside src/lib/data, so the scan is not blind", () => {
    const source = readFileSync(join(root, "src/lib/data/internal/connection.ts"), "utf8");
    expect(importedSpecifiers(source)).toContain("mongodb");
  });

  it("resolves alias and relative imports of the data module", () => {
    expect(dataTarget("src/app/page.tsx", "@/lib/data/internal/client")).toBe("internal/client");
    expect(dataTarget("src/app/api/x/route.ts", "../../../lib/data/internal/client.ts")).toBe(
      "internal/client",
    );
    expect(dataTarget("scripts/setup.ts", "../src/lib/data/internal/setup")).toBe("internal/setup");
    expect(dataTarget("src/app/page.tsx", "@/lib/data")).toBe("");
    expect(dataTarget("src/app/page.tsx", "@/lib/auth/session")).toBeNull();
  });

  it.each(internalSpellings)("refuses %s importing %s", (file, specifier) => {
    expect(violationsIn(file, `import { value } from "${specifier}";`)).toHaveLength(1);
  });

  it.each(accessSpellings)("accepts %s importing %s", (file, specifier) => {
    expect(violationsIn(file, `import { value } from "${specifier}";`)).toEqual([]);
  });

  it.each(dynamicLoads)("refuses %s loading dynamically: %s", (file, code) => {
    expect(violationsIn(file, code).length).toBeGreaterThan(0);
  });

  it("accepts a dynamic import of an unrelated module by a plain literal", () => {
    expect(violationsIn("src/app/example/route.ts", 'await import("next/headers");')).toEqual([]);
  });

  it("lets the application ask through access/ask but never call the matcher", () => {
    for (const specifier of [
      "@/lib/data/access/matching",
      "../../../lib/data/access/matching.ts",
      "@/lib/data/access/../access/matching",
    ]) {
      expect(
        violationsIn("src/app/(employee)/chat/actions.ts", `import { match } from "${specifier}";`),
      ).toEqual([
        "src/app/(employee)/chat/actions.ts imports the matcher; it asks through access/ask",
      ]);
    }
    expect(
      violationsIn(
        "src/app/(employee)/chat/actions.ts",
        'import { askQuestion } from "@/lib/data/access/ask";',
      ),
    ).toEqual([]);
    // The evaluation measures the matcher itself, with the bands it is testing.
    expect(
      violationsIn(
        "tests/eval/matching.eval.ts",
        'import { match } from "@/lib/data/access/matching";',
      ),
    ).toEqual([]);
  });

  it.each(leakingAccessModules)("refuses an access module that hands on a handle: %s", (code) => {
    expect(violationsIn("src/lib/data/access/example.ts", code).length).toBeGreaterThan(0);
  });

  it("accepts an access module that keeps the client to itself", () => {
    expect(violationsIn("src/lib/data/access/example.ts", scopedAccessModule)).toEqual([]);
  });

  it.each(scannedFiles)("%s respects the data boundary", (file) => {
    expect(violations(file)).toEqual([]);
  });

  it("keeps the database client server-only", () => {
    const source = readFileSync(join(root, "src/lib/data/internal/client.ts"), "utf8");
    expect(source).toMatch(/^import "server-only";/m);
  });

  it("keeps setup-only credentials out of the application", () => {
    const setupOnly = /MONGODB_ROOT|MONGODB_APP_PASSWORD|MONGODB_ADMIN_PASSWORD/;
    const readers = scannedFiles.filter(
      (file) =>
        !file.startsWith("src/lib/data/internal/") &&
        !file.startsWith("tests/data/") &&
        file !== "src/lib/data/import-boundary.test.ts" &&
        // Names the migration user's password to pin the files that read it.
        file !== "src/lib/auth/secret-isolation.test.ts" &&
        // Generates the local container's root password; exactly this one script may name it.
        file !== "scripts/data-env.mjs" &&
        setupOnly.test(readFileSync(join(root, file), "utf8")),
    );
    expect(readers).toEqual([]);
  });
});

// Each case lints real source with the project's configuration. The first lint loads the
// configuration and its plugins, which alone can take several seconds, so that is done once
// before the cases, and each case is allowed more than one lint takes on a loaded machine.
describe("the no-restricted-imports rule", { timeout: 30_000 }, () => {
  const eslint = new ESLint({ cwd: root });

  beforeAll(async () => {
    await eslint.lintText("export const warm = 1;\n", { filePath: join(root, "src/warm-up.ts") });
  }, 120_000);

  async function restrictedImportErrors(filePath: string, code: string): Promise<number> {
    const [result] = await eslint.lintText(`${code}\nexport const used = value;\n`, { filePath });
    return result.messages.filter((message) => message.ruleId === "no-restricted-imports").length;
  }

  it.each([
    ["src/app/example/route.ts", 'import { value } from "mongodb";'],
    ["src/app/example/route.ts", 'import { value } from "mongodb/lib/index.js";'],
    ["src/app/example/route.ts", 'import { value } from "@/lib/data/internal/client";'],
    ["src/app/example/route.ts", 'import { value } from "../../lib/data/internal/client";'],
    ["src/app/example/route.ts", 'import { value } from "@/lib/data";'],
    ["src/lib/auth/example.ts", 'import { value } from "../data/internal/migrations";'],
    ["src/lib/example.ts", 'import { value } from "./data/internal/client";'],
    ["scripts/example.ts", 'import { value } from "../src/lib/data/internal/client";'],
    ["tests/data/example.test.ts", 'import { value } from "mongodb";'],
    ["tests/integration/example.test.ts", 'import { value } from "@/lib/data/internal/setup";'],
  ])("rejects %s importing: %s", async (filePath, code) => {
    expect(await restrictedImportErrors(filePath, code)).toBeGreaterThan(0);
  });

  it.each(internalSpellings)("rejects %s importing %s", async (filePath, specifier) => {
    const code = `import { value } from ${JSON.stringify(specifier)};`;
    expect(await restrictedImportErrors(filePath, code)).toBeGreaterThan(0);
  });

  async function syntaxErrors(filePath: string, code: string): Promise<number> {
    const [result] = await eslint.lintText(`${code}\n`, { filePath });
    return result.messages.filter((message) => message.ruleId === "no-restricted-syntax").length;
  }

  it.each(dynamicLoads)("rejects %s loading dynamically: %s", async (filePath, code) => {
    expect(await syntaxErrors(filePath, `export async function load() {\n${code}\n}`)).toBe(1);
  });

  it.each([
    'return import("next/headers");',
    'return import("@/lib/metadata");',
    'return require("./data-table");',
    'return import("mongodb-memory");',
  ])("allows a dynamic load of an unrelated module: %s", async (statement) => {
    const code = `export async function load() {\n  ${statement}\n}`;
    expect(await syntaxErrors("src/app/example/route.ts", code)).toBe(0);
  });

  it.each(leakingAccessModules)("rejects an access module that hands on: %s", async (code) => {
    expect(await syntaxErrors("src/lib/data/access/example.ts", code)).toBeGreaterThan(0);
  });

  it("allows an access module that keeps the client to itself", async () => {
    expect(await syntaxErrors("src/lib/data/access/example.ts", scopedAccessModule)).toBe(0);
  });

  it.each(accessSpellings)("allows %s importing %s", async (filePath, specifier) => {
    const code = `import { value } from ${JSON.stringify(specifier)};`;
    expect(await restrictedImportErrors(filePath, code)).toBe(0);
  });

  it.each([
    ["src/app/example/route.ts", 'import { value } from "@/lib/data/access/requests";'],
    ["src/lib/data/access/requests.ts", 'import { value } from "mongodb";'],
    ["src/lib/data/access/requests.ts", 'import { value } from "../internal/client";'],
    ["src/lib/auth/example.ts", 'import { value } from "../data/access/requests";'],
    ["scripts/example.ts", 'import { value } from "../src/lib/data/internal/setup";'],
    ["tests/data/example.test.ts", 'import { value } from "@/lib/data/internal/migrations";'],
    [
      "src/lib/auth/provisioning.ts",
      'import { value } from "../data/internal/provisioner/provisioner";',
    ],
    [
      "tests/integration/account-states.test.ts",
      'import { value } from "@/lib/data/internal/policy";',
    ],
    [
      "tests/integration/account-states.test.ts",
      'import { value } from "@/lib/data/internal/client";',
    ],
    ["src/lib/auth/session.ts", 'import { value } from "@/lib/data/internal/policy";'],
    [
      "tests/integration/support.ts",
      'import { value } from "@/lib/data/internal/privileged/people-service";',
    ],
  ])("allows %s importing: %s", async (filePath, code) => {
    expect(await restrictedImportErrors(filePath, code)).toBe(0);
  });

  // The provisioner exception is exact (eslint.config.mjs and violationsIn).
  it.each([
    [
      "src/lib/auth/provisioning.ts",
      'import { value } from "../data/internal/provisioner/loader";',
    ],
    ["src/lib/auth/provisioning.ts", 'import { value } from "../data/internal/setup";'],
    ["src/lib/auth/other.ts", 'import { value } from "../data/internal/provisioner/provisioner";'],
    // The helpers' exception is exact: one file, one module.
    [
      "tests/integration/access.test.ts",
      'import { value } from "@/lib/data/internal/privileged/people-service";',
    ],
    ["tests/integration/support.ts", 'import { value } from "@/lib/data/internal/client";'],
    // The session's exception is exact: one file, one module.
    ["src/lib/auth/access.ts", 'import { value } from "@/lib/data/internal/policy";'],
    ["src/lib/auth/session.test.ts", 'import { value } from "@/lib/data/internal/policy";'],
    ["src/lib/auth/session.ts", 'import { value } from "@/lib/data/internal/client";'],
    // The account-states suite's exception is exact too: one file, two modules.
    ["tests/integration/session.test.ts", 'import { value } from "@/lib/data/internal/policy";'],
    [
      "tests/integration/account-states.test.ts",
      'import { value } from "@/lib/data/internal/setup";',
    ],
    [
      "tests/integration/account-states.test.ts",
      'import { value } from "@/lib/data/internal/provisioner/provisioner";',
    ],
  ])("refuses %s: %s, in the scan and the lint rule", async (file, code) => {
    expect(violationsIn(file, code)).toHaveLength(1);
    expect(await restrictedImportErrors(file, code)).toBe(1);
  });
});

/**
 * The access matrix's meta-test discovers modules at the top level of src/lib/data/access, by
 * .ts file name. A subfolder or a .tsx file there would hold access functions it never sees, so
 * the layout itself is checked.
 */
function accessLayoutViolations(entries: { name: string; isDirectory: boolean }[]): string[] {
  return entries.flatMap(({ name, isDirectory }) => {
    if (isDirectory) return [`subfolder ${name}`];
    if (name.endsWith(".tsx")) return [`.tsx file ${name}`];
    return [];
  });
}

describe("the access folder layout", () => {
  it("has no subfolders and no .tsx files, so every access module is discovered", () => {
    const entries = readdirSync(join(root, "src/lib/data/access"), { withFileTypes: true }).map(
      (entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }),
    );
    expect(entries.length).toBeGreaterThan(3);
    expect(accessLayoutViolations(entries)).toEqual([]);
  });

  it("would refuse a subfolder or a .tsx file (fixture)", () => {
    expect(
      accessLayoutViolations([
        { name: "people.ts", isDirectory: false },
        { name: "hidden", isDirectory: true },
        { name: "widgets.tsx", isDirectory: false },
      ]),
    ).toEqual(["subfolder hidden", ".tsx file widgets.tsx"]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
