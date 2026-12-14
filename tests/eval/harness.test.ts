import { describe, expect, it } from "vitest";

import { reportFor } from "./harness";
import type { Outcome } from "./metrics";
import { readEvalSet } from "./set";

/* The report: pinned to its settings, and for a holdout free of any question or result. */

const set = readEvalSet();
const outcome = (expect: string, key: string | null, score = 9): Outcome => ({
  id: `id-${expect}-${key}`,
  text: "a question",
  asker: "payroll",
  type: expect === "none" ? "off_topic" : "paraphrase",
  expect,
  results: key ? [{ key, score }] : [],
});
const outcomes = [
  outcome("faq:payday", "faq:payday"),
  outcome("faq:payday", "faq:payslips"),
  outcome("none", "faq:parking", 1),
  outcome("none", "faq:parking", 9),
];
const store = { mayRead: () => true };
const retriever = { name: "keyword", model: null };

describe("an evaluation report", () => {
  it("carries the set version, retriever, model, thresholds and commit", () => {
    const report = reportFor(set, store, retriever, { high: 5 }, outcomes, { commit: "abc1234" });
    expect(report).toMatchObject({
      set: "dev",
      setVersion: set.version,
      retriever: "keyword",
      model: null,
      thresholds: { high: 5 },
      commit: "abc1234",
      counts: { questions: 4 },
    });
  });

  it("lists as missed a wrong top result, and a confident answer to a question expecting nothing", () => {
    const report = reportFor(set, store, retriever, { high: 5 }, outcomes, { commit: "abc1234" });
    expect(report.misses).toEqual([
      expect.stringContaining("expects faq:payday; got faq:payslips 9"),
      expect.stringContaining("expects none; got faq:parking 9"),
    ]);
  });

  it("holds no question or result for a holdout run", () => {
    const report = reportFor(set, store, retriever, { high: 5 }, outcomes, {
      commit: "abc1234",
      holdout: true,
    });
    expect(report.misses).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("a question");
    expect(JSON.stringify(report)).not.toContain("faq:");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
