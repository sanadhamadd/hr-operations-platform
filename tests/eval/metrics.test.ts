import { describe, expect, it } from "vitest";

import { metricsFor, type Outcome } from "./metrics";

/*
 * Each metric on small hand-made runs, so a change to how one is counted shows here before it
 * moves a report.
 */

const outcome = (expect: string, results: [string, number][], change: Partial<Outcome> = {}) =>
  ({
    id: `q${Math.random()}`,
    text: "question",
    asker: "payroll",
    type: "paraphrase",
    expect,
    results: results.map(([key, score]) => ({ key, score })),
    ...change,
  }) as Outcome;

const anyone = () => true;

describe("evaluation metrics", () => {
  it("count a target found down to rank 5 as recalled, and not at rank 6", () => {
    const keys = ["faq:a", "faq:b", "faq:c", "faq:d"];
    const atFive = outcome("faq:t", [...keys.map((k): [string, number] => [k, 1]), ["faq:t", 1]]);
    const atSix = outcome("faq:t", [
      ...[...keys, "faq:e"].map((k): [string, number] => [k, 1]),
      ["faq:t", 1],
    ]);
    expect(metricsFor([atFive, atSix], 10, anyone).recallAt5).toBe(0.5);
  });

  it("judge only confident top results for precision and wrong FAQs", () => {
    const metrics = metricsFor(
      [
        outcome("faq:t", [["faq:t", 9]]),
        outcome("faq:t", [["faq:other", 9]]),
        outcome("faq:t", [["policy:p#s", 9]]),
        outcome("faq:t", [["faq:other", 1]]),
      ],
      5,
      anyone,
    );
    expect(metrics.highBand).toBe(3);
    expect(metrics.highBandPrecision).toBe(0.3333);
    // A confident policy section is not a wrong FAQ; an unconfident wrong FAQ is not counted.
    expect(metrics.wrongFaqRate).toBe(0.25);
  });

  it("count a confident answer to a question expecting nothing as wrong, and silence as held", () => {
    const metrics = metricsFor(
      [
        outcome("none", [["faq:a", 9]], { type: "off_topic" }),
        outcome("none", [["faq:a", 1]], { type: "off_topic" }),
        outcome("none", [], { type: "off_topic" }),
      ],
      5,
      anyone,
    );
    expect(metrics.recallAt5).toBeNull();
    expect(metrics.highBandPrecision).toBe(0);
    expect(metrics.noneHeld).toBe(0.6667);
  });

  it("count a list naming one source twice as a duplicate", () => {
    const metrics = metricsFor(
      [
        outcome("faq:t", [
          ["faq:t", 3],
          ["faq:t", 2],
        ]),
        outcome("faq:t", [["faq:t", 3]]),
      ],
      5,
      anyone,
    );
    expect(metrics.duplicateRate).toBe(0.5);
  });

  it("count every result the asker may not read as a leak, at any rank", () => {
    const hidden = new Set(["faq:managers-only"]);
    const metrics = metricsFor(
      [
        outcome("none", [
          ["faq:a", 3],
          ["faq:managers-only", 2],
        ]),
        outcome("faq:a", [
          ["faq:a", 3],
          ["faq:b", 2],
          ["faq:managers-only", 1],
        ]),
      ],
      5,
      (_asker, key) => !hidden.has(key),
    );
    expect(metrics.audienceLeaks).toBe(2);
  });

  it("give empty ratios as null rather than zero", () => {
    expect(metricsFor([], 5, anyone)).toMatchObject({
      questions: 0,
      recallAt5: null,
      highBandPrecision: null,
      noneHeld: null,
      wrongFaqRate: 0,
    });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
