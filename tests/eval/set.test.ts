import { describe, expect, it } from "vitest";

import { canRead, readEvalSet, setProblems, type EvalSet } from "./set";

/* The dev set keeps its own rules, and the checks catch a set that breaks them. */

const dev = readEvalSet();

describe("the dev set", () => {
  it("has at least 300 questions, of every type", () => {
    expect(dev.questions.length).toBeGreaterThanOrEqual(300);
    const types = new Set(dev.questions.map((question) => question.type));
    expect([...types].sort()).toEqual(
      ["audience", "hard_negative", "off_topic", "paraphrase", "policy"].sort(),
    );
  });

  it("is well formed", () => {
    expect(setProblems(dev)).toEqual([]);
  });

  it("asks each paraphrase target at least twice", () => {
    const counts = new Map<string, number>();
    for (const question of dev.questions.filter((q) => q.type === "paraphrase")) {
      counts.set(question.expect, (counts.get(question.expect) ?? 0) + 1);
    }
    expect([...counts].filter(([, count]) => count < 2)).toEqual([]);
  });

  it("asks every audience-limited FAQ of someone who may not read it, and someone who may", () => {
    const limited = dev.faqs.filter((faq) => !faq.audiences.includes("all"));
    for (const faq of limited) {
      const asked = dev.questions.filter((q) => q.type === "audience");
      const allowed = asked.some((q) => q.expect === `faq:${faq.label}`);
      const blocked = asked.some(
        (q) =>
          q.expect === "none" &&
          !canRead(q.asker, faq.audiences) &&
          asked.some((other) => other.text === q.text && other.expect === `faq:${faq.label}`),
      );
      expect({ faq: faq.label, allowed, blocked }).toEqual({
        faq: faq.label,
        allowed: true,
        blocked: true,
      });
    }
  });

  it("has a version that changes with its content", () => {
    expect(dev.version).toMatch(/^[0-9a-f]{12}$/);
    expect(readEvalSet().version).toBe(dev.version);
  });
});

describe("the set checks", () => {
  const broken = (change: Partial<EvalSet>): EvalSet => ({ ...dev, ...change });

  it("refuse a target the corpus does not have, and an FAQ the asker may not read", () => {
    const [first] = dev.questions;
    expect(setProblems(broken({ questions: [{ ...first, expect: "faq:nothing" }] }))).toEqual([
      expect.stringContaining("which the corpus does not have"),
    ]);
    expect(
      setProblems(
        broken({ questions: [{ ...first, asker: "payroll", expect: "faq:on-call-allowance" }] }),
      ),
    ).toEqual([expect.stringContaining("may not read")]);
  });

  it("refuse the same question asked twice by the same asker", () => {
    const [first] = dev.questions;
    expect(setProblems(broken({ questions: [first, first] }))).toEqual([
      expect.stringContaining("appears twice"),
    ]);
  });
});

describe("who may read an FAQ", () => {
  it("follows the application's audience rule", () => {
    expect(canRead("payroll", ["payroll"])).toBe(true);
    expect(canRead("payroll", ["engineering", "managers"])).toBe(false);
    expect(canRead("manager", ["managers"])).toBe(true);
    expect(canRead("manager", ["engineering"])).toBe(false);
    expect(canRead("engineering", ["hr"])).toBe(false);
    expect(canRead("hr", ["engineering"])).toBe(true);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
