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

// no-restricted-imports checks only static import and export declarations, so dynamic loading is
// guarded separately: a computed import() or require() specifier is refused, and so is any dynamic
// load of the driver or of a data path, which must use a static import instead.
const dynamicMessage =
  "Load the data layer and the driver only with static imports, so the boundary rules apply.";
// The driver ("mongodb", "mongodb/..."), any path through lib/data, and a sibling "./data" or
// "../data" path. Selector regexes cannot contain a slash, so it is written \x2F.
const dataPath =
  "/^mongodb(\\x2F|$)|^(\\.\\x2F|(\\.\\.\\x2F)+)data(\\x2F|$)|(^|\\x2F)lib\\x2Fdata(\\x2F|$)/";
const dynamicImportSelectors = [
  { selector: "ImportExpression[source.type!='Literal']", message: dynamicMessage },
  { selector: `ImportExpression[source.value=${dataPath}]`, message: dynamicMessage },
  {
    selector: "CallExpression[callee.name='require'][arguments.0.type!='Literal']",
    message: dynamicMessage,
  },
  {
    selector: `CallExpression[callee.name='require'][arguments.0.value=${dataPath}]`,
    message: dynamicMessage,
  },
];

// Access modules may use the internal modules but never hand them on: no re-export from internal
// or the driver, no export of the raw client functions, and no exported signature typed with a
// driver handle. This cannot see a handle passed on through an object, an inferred return type or
// an intermediate variable; import-boundary.test.ts catches some of those forms, and the database
// roles remain the layer underneath, since the application user can only find, insert and update
// the collections its role names.
const rawHandle = "/^(getDatabase|createMongoClient|createUserClient)$/";
const driverType = "/^(Db|MongoClient|Collection|ClientSession)$/";
const accessMessageExports =
  "Access modules must not pass on the database client, a driver handle or internal modules.";
const accessExportSelectors = [
  "ExportNamedDeclaration[source.value=/internal|mongodb/]",
  "ExportAllDeclaration[source.value=/internal|mongodb/]",
  `ExportNamedDeclaration > ExportSpecifier[local.name=${rawHandle}]`,
  `ExportDefaultDeclaration > Identifier[name=${rawHandle}]`,
  `ExportNamedDeclaration VariableDeclarator[init.type='Identifier'][init.name=${rawHandle}]`,
  `ExportNamedDeclaration > FunctionDeclaration > TSTypeAnnotation TSTypeReference[typeName.name=${driverType}]`,
  `ExportNamedDeclaration > VariableDeclaration > VariableDeclarator > Identifier > TSTypeAnnotation TSTypeReference[typeName.name=${driverType}]`,
  `ExportNamedDeclaration > VariableDeclaration > VariableDeclarator > ArrowFunctionExpression > TSTypeAnnotation TSTypeReference[typeName.name=${driverType}]`,
].map((selector) => ({ selector, message: accessMessageExports }));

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
    // The provisioning command line, and it alone, may use the provisioner: the only writer of
    // people.manage. provisioner.test.ts checks that no other file imports it.
    files: ["src/lib/auth/provisioning.ts"],
    rules: {
      "no-restricted-imports": dataRestriction(
        [
          "(^|/)lib/data(/(?!access(/|$)|internal/provisioner/provisioner(\\.ts)?$)|$)",
          "^(\\./|(\\.\\./)+)data(/(?!access(/|$)|internal/provisioner/provisioner(\\.ts)?$)|$)",
        ],
        "provisioning.ts may import only the provisioner and the access modules.",
      ),
    },
  },
  {
    // The session resolves the verified user's capabilities: the policy module, and nothing else
    // internal. import-boundary.test.ts holds the same rule.
    files: ["src/lib/auth/session.ts"],
    rules: {
      "no-restricted-imports": dataRestriction(
        [
          "(^|/)lib/data(/(?!access(/|$)|internal/policy(\\.ts)?$)|$)",
          "^(\\./|(\\.\\./)+)data(/(?!access(/|$)|internal/policy(\\.ts)?$)|$)",
        ],
        "The session may import only the policy module and the access modules.",
      ),
    },
  },
  {
    // The integration helpers terminate a person through the people service, the one internal
    // module they may use: no command terminates a person, so tests add no production surface.
    // import-boundary.test.ts holds the same rule.
    files: ["tests/integration/support.ts"],
    rules: {
      "no-restricted-imports": dataRestriction(
        ["(^|/)lib/data(/(?!access(/|$)|internal/privileged/people-service(\\.ts)?$)|$)"],
        "The integration helpers may import only the people service.",
      ),
    },
  },
  {
    // The account-states suite compares what the application's own reader decides for each
    // membership with what the pages and APIs answer, so it alone among the integration tests uses
    // that reader: the policy and client modules, nothing else internal (Hunter T6b1 M2).
    // import-boundary.test.ts holds the same rule.
    files: ["tests/integration/account-states.test.ts"],
    rules: {
      "no-restricted-imports": dataRestriction(
        ["(^|/)lib/data(/(?!access(/|$)|internal/(policy|client)(\\.ts)?$)|$)"],
        "The account-states suite may import only the policy and client modules.",
      ),
    },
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
    files: ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
    ignores: ["src/lib/data/**"],
    rules: { "no-restricted-syntax": ["error", ...dynamicImportSelectors] },
  },
  {
    files: ["src/lib/data/**"],
    rules: { "no-restricted-imports": "off" },
  },
  {
    files: ["src/lib/data/access/**"],
    rules: { "no-restricted-syntax": ["error", ...accessExportSelectors] },
  },
  globalIgnores([".next/**", "out/**", "build/**", "coverage/**", "next-env.d.ts"]),
]);

export default eslintConfig;

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
