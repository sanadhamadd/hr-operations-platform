import { readdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { matrix, viewerKinds, type Entry } from "../../../../tests/data/access/matrix";

// The access modules are server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

/** Exported functions of a module, leaving out classes (error types) and constants. */
function exportedFunctions(module: Record<string, unknown>): string[] {
  return Object.entries(module)
    .filter(
      ([, value]) =>
        typeof value === "function" && !/^class\b/.test(Function.prototype.toString.call(value)),
    )
    .map(([name]) => name);
}

/** Every exported function without a matrix entry, as module.name. */
export function missingEntries(
  modules: Record<string, Record<string, unknown>>,
  entries: readonly Pick<Entry, "module" | "fn">[],
): string[] {
  const covered = new Set(entries.map((entry) => `${entry.module}.${entry.fn}`));
  return Object.entries(modules).flatMap(([name, module]) =>
    exportedFunctions(module)
      .map((fn) => `${name}.${fn}`)
      .filter((key) => !covered.has(key)),
  );
}

const accessDirectory = join(process.cwd(), "src", "lib", "data", "access");
/** Modules that hold only shared constants for the access modules, and no access function. */
const constantModules = ["read-limits"];
/**
 * Modules outside the read matrix, with exactly the functions they may export. password-expiry
 * reads nothing and takes no capabilities: it uses up a reset's password expiry for the account
 * the session verified, and tests/data/provisioner-reset.test.ts covers it. people-changes makes
 * HR's changes, each through the people service, and tests/data/access/people-changes.test.ts
 * checks each one for every viewer kind. policy-changes and faq-changes make HR's changes to
 * policies and FAQs through the content service, and their own tests check who may make each.
 * request-changes reads and changes a member's own drafts, and decides a request's steps, through
 * the request service, which decides in its transaction what is theirs and who may decide; its own
 * test checks each call and refusal. suggestion-changes sends and withdraws a member's own FAQ
 * suggestions through the suggestion service, and decides them for HR through the content
 * service, each checking the actor in its transaction; tests/data/suggestion-access.test.ts
 * checks who may make each. enrolment checks a one-time code, spends its grant and audits the
 * result for the account the session verified, taking no capabilities;
 * tests/data/enrolment.test.ts covers it.
 */
const writeModules: Record<string, readonly string[]> = {
  "password-expiry": ["consumePasswordExpiry"],
  enrolment: [
    "checkEnrolmentCode",
    "recordEnrolmentUse",
    "currentEnrolmentUse",
    "recordFactorEnrolled",
  ],
  "people-changes": [
    "createPerson",
    "updateDetails",
    "updateOrganisation",
    "setLeave",
    "changeManager",
    "terminate",
    "returnPerson",
    "transferRoot",
    "setRole",
    "invite",
    "disable",
    "enable",
  ],
  "policy-changes": ["createPolicy", "savePolicyDraft", "publishPolicy", "discardPolicyDraft"],
  "faq-changes": [
    "createFaq",
    "editFaq",
    "restoreFaq",
    "confirmFaq",
    "mergeFaq",
    "splitFaq",
    "answerGroup",
  ],
  "request-changes": [
    "myDraft",
    "myDrafts",
    "saveDraft",
    "discardDraft",
    "submitDraft",
    "decideManagerStep",
    "decideHrStep",
    "withdrawRequest",
    "skipManagerStep",
    "closeRequest",
  ],
  "suggestion-changes": [
    "suggestChange",
    "withdrawSuggestion",
    "approveSuggestion",
    "rejectSuggestion",
  ],
};
/**
 * Modules that read nothing and hold a rule the access modules share, with exactly the functions
 * they may export. audiences gives the audiences a viewer reads; faqs and retrieval build their
 * filters from it, and their matrix entries check the result for every viewer kind. unavailable
 * tells pages an outage from a missing record; its own test covers it.
 */
const ruleModules: Record<string, readonly string[]> = {
  audiences: ["formAudiences", "readerAudiences"],
  unavailable: ["orUnavailable"],
};
const moduleNames = readdirSync(accessDirectory)
  .filter((file) => /\.ts$/.test(file) && !/\.test\.ts$/.test(file))
  .map((file) => file.replace(/\.ts$/, ""))
  .filter(
    (name) =>
      !constantModules.includes(name) &&
      !Object.hasOwn(writeModules, name) &&
      !Object.hasOwn(ruleModules, name),
  );

async function accessModules(): Promise<Record<string, Record<string, unknown>>> {
  const entries = await Promise.all(
    moduleNames.map(
      async (name) => [name, (await import(`./${name}.ts`)) as Record<string, unknown>] as const,
    ),
  );
  return Object.fromEntries(entries);
}

describe("the access matrix", () => {
  it("covers every module in src/lib/data/access", async () => {
    expect(moduleNames.sort()).toEqual([
      "acting-user",
      "analytics",
      "answers",
      "approvals",
      "ask",
      "audit",
      "faqs",
      "forms",
      "inbox",
      "matching",
      "notifications",
      "org",
      "people",
      "policies",
      "questions",
      "requests",
      "retrieval",
      "suggestions",
    ]);
    expect(Object.keys(await accessModules()).sort()).toEqual(
      [...new Set(matrix.map((entry) => entry.module))].sort(),
    );
  });

  it("lets a constants module through only while it exports no function", async () => {
    for (const name of constantModules) {
      const constants = (await import(`./${name}.ts`)) as Record<string, unknown>;
      expect(exportedFunctions(constants), name).toEqual([]);
    }
  });

  it("lets a module outside the matrix export only its named functions", async () => {
    for (const [name, functions] of Object.entries({ ...writeModules, ...ruleModules })) {
      const loaded = (await import(`./${name}.ts`)) as Record<string, unknown>;
      expect(exportedFunctions(loaded).sort(), name).toEqual([...functions].sort());
    }
  });

  it("has an entry for every exported access function", async () => {
    expect(missingEntries(await accessModules(), matrix)).toEqual([]);
  });

  it("names only functions that exist", async () => {
    const modules = await accessModules();
    for (const entry of matrix) {
      expect(typeof modules[entry.module]?.[entry.fn], `${entry.module}.${entry.fn}`).toBe(
        "function",
      );
    }
  });

  it("gives every entry an outcome for every viewer kind", () => {
    for (const entry of matrix) {
      expect(Object.keys(entry.expect).sort(), `${entry.module}.${entry.fn}`).toEqual(
        [...viewerKinds].sort(),
      );
    }
  });

  it("fails when an export is added without an entry (mutation proof)", async () => {
    const modules = await accessModules();
    const mutated = {
      ...modules,
      people: { ...modules.people, listEveryone: async () => [] },
    };
    expect(missingEntries(mutated, matrix)).toEqual(["people.listEveryone"]);
  });

  it("does not count error classes or constants as functions", () => {
    class Refused extends Error {}
    expect(exportedFunctions({ Refused, limit: 200, read: () => 1 })).toEqual(["read"]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
