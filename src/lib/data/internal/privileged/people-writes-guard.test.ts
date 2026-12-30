import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/*
 * A decision on a request's manager step is safe against a people change made at the same moment
 * because the two touch a common guard: the decision touches reportingLines and
 * activePeopleManagers. A manager's reassignment, termination, disable or demotion touches
 * reportingLines today, and every people-service write ends by touching activePeopleManagers.
 * That final touch is what covers any write, now or later, that reaches a manager's standing
 * without passing through the reporting lines. This scan is the tripwire for it: every write goes
 * through `transact`, `transact` touches the guard after the work, and only the password-expiry
 * record opts out. The data tests check the real writes behaviourally.
 */

const source = readFileSync(
  join(process.cwd(), "src/lib/data/internal/privileged/people-service.ts"),
  "utf8",
);

/** The service's methods, from its type. */
const methods = (() => {
  const start = source.indexOf("export type PeopleService = {");
  const end = source.indexOf("\n};", start);
  return [...source.slice(start, end).matchAll(/^ {2}(\w+)\(/gm)].map((match) => match[1]!);
})();

/** Each method's body, from the object the service returns. */
const bodies = (() => {
  const start = source.indexOf("function buildPeopleService(");
  const text = source.slice(start);
  const heads = [...text.matchAll(/^ {4}async (\w+)\(/gm)];
  return Object.fromEntries(
    heads.map((head, index) => [
      head[1]!,
      text.slice(head.index, heads[index + 1]?.index ?? text.length),
    ]),
  );
})();

/** The methods that write without the touch: a use record each, decided by its key. */
const optedOut = ["usePasswordExpiry", "spendEnrolmentGrant"];

describe("people-service writes and the activePeopleManagers guard", () => {
  it("reads the service's methods and their bodies", () => {
    expect(methods).toEqual(expect.arrayContaining(["setRole", "disable", "terminate"]));
    expect(Object.keys(bodies).sort()).toEqual([...methods].sort());
  });

  it("touches the guard in transact, after the work, for every write", () => {
    const start = source.indexOf("async function transact<T>(");
    const body = source.slice(start, source.indexOf("\n  }\n", start));
    expect(body).toMatch(/write = true/);
    expect(body).toMatch(
      /const result = await work\(tx\);[\s\S]*?if \(write\) await touchOnce\(tx, \["activePeopleManagers"\]\);[\s\S]*?return result;/,
    );
    // transact is the only way into a transaction.
    expect(source.match(/\binTransaction\(/g)).toHaveLength(1);
  });

  it("sends every method that writes through transact, and only the two use records opt out", () => {
    for (const method of methods) {
      const body = bodies[method]!;
      expect(body, method).toMatch(/\btransact\(/);
      const optOut = /\btransact\([\s\S]*?,\s*false\s*\)/.test(body);
      expect(optOut, method).toBe(optedOut.includes(method));
    }
  });

  it("would notice a write that skips the touch (fixture)", () => {
    const skipping = "await transact((tx) => tx.memberships.updateOne(filter, change), false);";
    expect(/\btransact\([\s\S]*?,\s*false\s*\)/.test(skipping)).toBe(true);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
