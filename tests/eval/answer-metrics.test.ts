import { describe, expect, it } from "vitest";

import {
  answerGates,
  answerMetrics,
  answerMisses,
  correct,
  type AnswerOutcome,
} from "./answer-metrics";
import { answerSetProblems, readAnswerSet, readEvalSet, type AnswerSet } from "./set";

/*
 * The answer metrics on hand-made outcomes, and the committed answer cases' own checks.
 */

const base = { asker: "payroll", text: "a question" } as const;
const outcome = (change: Partial<AnswerOutcome> & Pick<AnswerOutcome, "expect" | "kind">) =>
  ({
    id: `id-${change.text ?? Math.random()}`,
    ...base,
    shown: [],
    relatedShown: [],
    exactOutOfScope: false,
    unsupported: 0,
    leaked: 0,
    ...change,
  }) as AnswerOutcome;

const A = "policy:leave#A";
const B = "policy:leave#B";
const C = "policy:leave#C";

describe("the answer metrics", () => {
  it("measures citations only on the expected FAQ's answer, shown or offered", () => {
    const outcomes = [
      outcome({
        expect: "answered",
        kind: "answered",
        faq: "allowance",
        cites: [A, B],
        shown: [{ faq: "faq:allowance", cited: [A, C] }],
      }),
      outcome({
        expect: "answered",
        kind: "possible",
        faq: "carry",
        cites: [B],
        shown: [
          { faq: "faq:other", cited: [C] },
          { faq: "faq:carry", cited: [B] },
        ],
      }),
      outcome({ expect: "answered", kind: "out_of_scope", faq: "missed", cites: [A] }),
    ];
    const metrics = answerMetrics(outcomes);
    expect(metrics.answerShown).toBe(0.6667);
    expect(metrics.answeredExactly).toBe(0.3333);
    // Cited A, C and B; A and B named: 2 of 3. Named A, B and B; found A and B: 2 of 3.
    expect(metrics.citationPrecision).toBe(0.6667);
    expect(metrics.citationRecall).toBe(0.6667);
  });

  it("counts every unsupported citation and every leak, and gates both at zero", () => {
    const metrics = answerMetrics([
      outcome({ expect: "clarify", kind: "clarify", related: [A], unsupported: 2 }),
      outcome({ expect: "unanswered", kind: "possible", hidden: "secret", leaked: 1 }),
    ]);
    expect(metrics.unsupportedCitations).toBe(2);
    expect(metrics.audienceLeaks).toBe(1);
    expect(answerGates).toEqual({
      unsupportedCitations: { atMost: 0 },
      audienceLeaks: { atMost: 0 },
    });
  });

  it("measures related sections over every clarify result, and recall over clarify cases", () => {
    const metrics = answerMetrics([
      outcome({ expect: "clarify", kind: "clarify", related: [A, B], relatedShown: [A, C] }),
      outcome({ expect: "clarify", kind: "out_of_scope", related: [B] }),
      // A clarify result for another kind of case: every section it shows counts as unrelated.
      outcome({ expect: "out_of_scope", kind: "clarify", relatedShown: [C] }),
    ]);
    expect(metrics.clarifyCorrect).toBe(0.5);
    expect(metrics.relatedPrecision).toBe(0.3333);
    expect(metrics.relatedRecall).toBe(0.3333);
  });

  it("counts out_of_scope only when exact, and holds the pin only when every pinned case is", () => {
    const exact = outcome({
      expect: "out_of_scope",
      kind: "out_of_scope",
      exactOutOfScope: true,
      pinned: true,
    });
    const loose = outcome({ expect: "out_of_scope", kind: "out_of_scope" });
    expect(answerMetrics([exact, loose]).outOfScopeCorrect).toBe(0.5);
    expect(answerMetrics([exact, loose]).pinnedOutOfScope).toBe(true);
    expect(answerMetrics([{ ...exact, exactOutOfScope: false }]).pinnedOutOfScope).toBe(false);
    expect(answerMetrics([loose]).pinnedOutOfScope).toBe(false);
  });

  it("takes clarify or out_of_scope for an unanswered case, and nothing else", () => {
    for (const [kind, right] of [
      ["clarify", true],
      ["out_of_scope", true],
      ["possible", false],
      ["answered", false],
    ] as const) {
      expect(correct(outcome({ expect: "unanswered", kind, hidden: "secret" }))).toBe(right);
    }
  });

  it("is null where nothing was measured, and names each miss on one line", () => {
    const empty = answerMetrics([]);
    expect(empty.citationPrecision).toBeNull();
    expect(empty.relatedPrecision).toBeNull();
    expect(empty.outOfScopeCorrect).toBeNull();
    expect(
      answerMisses([
        outcome({ id: "a1", expect: "answered", kind: "clarify", faq: "x", relatedShown: [A] }),
        outcome({ id: "a2", expect: "clarify", kind: "out_of_scope", related: [A] }),
        outcome({
          id: "a3",
          expect: "unanswered",
          kind: "possible",
          hidden: "y",
          shown: [{ faq: "faq:z", cited: [] }],
        }),
        outcome({ id: "a4", expect: "out_of_scope", kind: "out_of_scope", exactOutOfScope: true }),
      ]),
    ).toEqual([
      `a1: answered faq:x -> clarify ${A}`,
      "a2: clarify -> out_of_scope",
      "a3: unanswered -> possible faq:z",
    ]);
  });
});

describe("the answer cases", () => {
  const set = readEvalSet();

  it("read cleanly, with every kind of case and a pinned out_of_scope", () => {
    const answers = readAnswerSet(set);
    const kinds = new Set(answers.cases.map((item) => item.expect));
    expect([...kinds].sort()).toEqual(["answered", "clarify", "out_of_scope", "unanswered"]);
    expect(answers.cases.filter((item) => item.pinned)).toHaveLength(1);
  });

  it("refuse a case that breaks its rules", () => {
    const answers = readAnswerSet(set);
    const broken: AnswerSet = {
      ...answers,
      links: { ...answers.links, nobody: ["policy:none#None"] },
      cases: [
        ...answers.cases,
        { id: "x1", asker: "payroll", text: "t1", expect: "answered", faq: "payroll-cutoff" },
        { id: "x2", asker: "payroll", text: "t2", expect: "unanswered", hidden: "payday" },
        { id: "x3", asker: "payroll", text: "t3", expect: "clarify", related: [] },
        { id: "x4", asker: "payroll", text: "t4", expect: "clarify", related: ["policy:a#b"] },
        { id: "x5", asker: "payroll", text: "t5", expect: "out_of_scope", faq: "payday" },
      ],
    };
    const problems = answerSetProblems(set, broken).join("\n");
    expect(problems).toMatch(/links name FAQ nobody/);
    expect(problems).toMatch(/links of nobody name policy:none#None/);
    expect(problems).toMatch(/"t1".*must cite exactly/);
    expect(problems).toMatch(/"t2".*hides an FAQ its asker may read/);
    expect(problems).toMatch(/"t3".*only a clarify case names related sections/);
    expect(problems).toMatch(/"t4".*names policy:a#b/);
    expect(problems).toMatch(/"t5".*does not expect an answer/);
    expect(
      answerSetProblems(set, {
        ...answers,
        cases: answers.cases.map((item) => ({ ...item, pinned: false })),
      }),
    ).toContain("no out_of_scope case is pinned");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
