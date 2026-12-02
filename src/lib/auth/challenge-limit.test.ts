import { describe, expect, it } from "vitest";

import { ChallengeFailures, challengeWindowMs } from "./challenge-limit";

const start = 1_800_000_000_000;

describe("the challenge page's failure counter", () => {
  it("allows four failures and refuses from the fifth, a correct code included", () => {
    const failures = new ChallengeFailures();
    for (let n = 0; n < 4; n += 1) {
      expect(failures.allows("a", start + n)).toBe(true);
      failures.recordFailure("a", start + n);
    }
    expect(failures.allows("a", start + 10)).toBe(true);
    failures.recordFailure("a", start + 10);
    expect(failures.allows("a", start + 11)).toBe(false);
    expect(failures.allows("b", start + 11)).toBe(true);
  });

  it("forgets a failure once it is 15 minutes old (a sliding window)", () => {
    const failures = new ChallengeFailures();
    for (let n = 0; n < 5; n += 1) failures.recordFailure("a", start + n * 1000);
    expect(failures.allows("a", start + challengeWindowMs - 1)).toBe(false);
    // The first failure is now 15 minutes and one second old.
    expect(failures.allows("a", start + challengeWindowMs + 1000)).toBe(true);
  });

  it("counts only what it is told: checking records nothing", () => {
    const failures = new ChallengeFailures();
    for (let n = 0; n < 20; n += 1) expect(failures.allows("a", start)).toBe(true);
    expect(failures.size).toBe(0);
  });

  it("drops expired accounts and caps how many it holds (B's T10a2 note 4)", () => {
    const failures = new ChallengeFailures(5, 1000, 3);
    failures.recordFailure("old", start);
    failures.recordFailure("b", start + 2000);
    failures.recordFailure("c", start + 2001);
    failures.recordFailure("d", start + 2002);
    // "old" had expired and is dropped first, so nothing live is lost.
    expect(failures.size).toBe(3);
    failures.recordFailure("e", start + 2003);
    expect(failures.size).toBe(3);
    // Full of live accounts: the oldest ("b") is evicted.
    expect(failures.allows("b", start + 2004)).toBe(true);
    failures.recordFailure("c", start + 2005);
    failures.recordFailure("c", start + 2006);
    failures.recordFailure("c", start + 2007);
    failures.recordFailure("c", start + 2008);
    expect(failures.allows("c", start + 2009)).toBe(false);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
