import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// The data boundary: only src/lib/data talks to MongoDB. Everything else reaches data through the
// modules in src/lib/data/access, which scope every query to the signed-in viewer. The internal
// modules (the client, migrations, roles, setup) are not importable from outside, so no route can
// run an unscoped query. src/lib/data/import-boundary.test.ts enforces the same rules by scanning
// the source and by linting fixtures against this configuration.
const driverMessage =
  "Only src/lib/data may import the MongoDB driver. Use a module from @/lib/data/access.";
const accessMessage =
  "Import data access only from @/lib/data/access; the other data modules are internal.";

const driverRestrictions = {
  paths: [{ name: "mongodb", message: driverMessage }],
  patterns: [{ group: ["mongodb/*"], message: driverMessage }],
};

// A lint rule sees the specifier as written and cannot resolve it, so spellings that hide where an
// import goes are refused outright: a ./ or ../ segment after a directory name (such as
// "@/lib/data/access/../internal/client") and backslashes. The lib/data patterns below then only
// ever see normalised paths.
const normalisedPathMessage =
  "Write import paths without ./ or ../ after a directory name and without backslashes.";
const normalisedPathPatterns = [
  { regex: "(^|/)[^./][^/]*/(.*/)?\\.\\.?(/|$)", message: normalisedPathMessage },
  { regex: "\\\\", message: normalisedPathMessage },
];

function dataRestriction(regexes, message) {
  return [
    "error",
    {
      ...driverRestrictions,
      patterns: [
        ...driverRestrictions.patterns,
        ...normalisedPathPatterns,
        ...regexes.map((regex) => ({ regex, message })),
      ],
    },
  ];
}

// Any lib/data path except lib/data/access, by alias or by a relative path that names lib/data.
const anyLibData = "(^|/)lib/data(/(?!access(/|$))|$)";
// Files elsewhere in src/lib can reach the module as ./data or ../data without naming lib/data.
const siblingData = "^(\\./|(\\.\\./)+)data(/(?!access(/|$))|$)";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
    rules: { "no-restricted-imports": dataRestriction([anyLibData], accessMessage) },
  },
  {
    files: ["src/lib/**"],
    rules: { "no-restricted-imports": dataRestriction([anyLibData, siblingData], accessMessage) },
  },
  {
    // The setup command may prepare a database, and nothing else internal.
    files: ["scripts/**"],
    rules: {
      "no-restricted-imports": dataRestriction(
        ["(^|/)lib/data(/(?!access(/|$)|internal/setup(\\.ts)?$)|$)"],
        "Scripts may import only @/lib/data/internal/setup and the access modules.",
      ),
    },
  },
  {
    // The data tests exercise the internal modules directly, but still not the driver.
    files: ["tests/data/**"],
    rules: { "no-restricted-imports": ["error", driverRestrictions] },
  },
  {
    files: ["src/lib/data/**"],
    rules: { "no-restricted-imports": "off" },
  },
  globalIgnores([".next/**", "out/**", "build/**", "coverage/**", "next-env.d.ts"]),
]);

export default eslintConfig;
