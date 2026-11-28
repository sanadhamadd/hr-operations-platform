import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";

import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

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

// Static imports and re-exports, side-effect imports, dynamic imports and require calls.
const specifierPattern =
  /(?:\bfrom\s*|\bimport\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;

function importedSpecifiers(source: string): string[] {
  return [...source.matchAll(specifierPattern)].map((match) => match[1]);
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

function violationsIn(file: string, source: string): string[] {
  const inData = file.startsWith("src/lib/data/");
  const inDataTests = file.startsWith("tests/data/");
  const inScripts = file.startsWith("scripts/");

  return importedSpecifiers(source).flatMap((specifier) => {
    if (isDriver(specifier)) return inData ? [] : [`${file} imports ${specifier}`];

    const target = dataTarget(file, specifier);
    if (target === null || inData || inDataTests) return [];
    if (target === "access" || target.startsWith("access/")) return [];
    if (inScripts && target === "internal/setup") return [];
    return [`${file} imports internal data module ${specifier}`];
  });
}

const violations = (file: string) => violationsIn(file, readFileSync(join(root, file), "utf8"));

// Spellings that all reach an internal module, and must all be refused by both guards.
const internalSpellings: [file: string, specifier: string][] = [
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

// Spellings of the access modules that both guards must accept.
const accessSpellings: [file: string, specifier: string][] = [
  ["src/app/example/route.ts", "@/lib/data/access/requests"],
  ["src/app/example/route.ts", "@/lib/data/access/requests.ts"],
  ["src/app/example/route.ts", "@/lib/data/access"],
  ["src/app/example/route.ts", "../../lib/data/access/requests"],
  ["src/lib/auth/example.ts", "../data/access/requests"],
];

describe("data access boundary", () => {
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
        setupOnly.test(readFileSync(join(root, file), "utf8")),
    );
    expect(readers).toEqual([]);
  });
});

describe("the no-restricted-imports rule", () => {
  const eslint = new ESLint({ cwd: root });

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
  ])("allows %s importing: %s", async (filePath, code) => {
    expect(await restrictedImportErrors(filePath, code)).toBe(0);
  });
});
