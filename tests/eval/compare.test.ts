import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { chosen, comparisonFile, readReports, renderComparison, type Name } from "./compare";
import type { Report } from "./harness";

/* The committed comparison and the rule that picks a retriever. */

const reportsWith = (numbers: Record<Name, [number, number | null]>) =>
  Object.fromEntries(
    Object.entries(numbers).map(([name, [recallAt5, highBandPrecision]]) => [
      name,
      { metrics: { recallAt5, highBandPrecision } } as Report,
    ]),
  ) as Record<Name, Report>;

describe("the choice", () => {
  it("adopts hybrid when it beats both on recall without lower precision", () => {
    expect(
      chosen(reportsWith({ keyword: [0.8, 0.7], vector: [0.9, 0.9], hybrid: [0.95, 0.9] })),
    ).toBe("hybrid");
  });

  it("keeps hybrid out when its precision is lower, however good its recall", () => {
    expect(
      chosen(reportsWith({ keyword: [0.8, 0.7], vector: [0.9, 0.9], hybrid: [0.99, 0.89] })),
    ).toBe("vector");
  });

  it("keeps hybrid out when it only ties on recall", () => {
    expect(chosen(reportsWith({ keyword: [0.8, 0.7], vector: [0.9, 0.9], hybrid: [0.9, 1] }))).toBe(
      "vector",
    );
  });

  it("counts a retriever that answers nothing confidently as precision 0", () => {
    expect(
      chosen(reportsWith({ keyword: [0.8, 0.7], vector: [0.9, 0.9], hybrid: [0.95, null] })),
    ).toBe("vector");
  });

  it("otherwise picks the higher recall, then the higher precision", () => {
    expect(
      chosen(reportsWith({ keyword: [0.9, 0.7], vector: [0.85, 0.99], hybrid: [0.5, 1] })),
    ).toBe("keyword");
    expect(chosen(reportsWith({ keyword: [0.9, 0.7], vector: [0.9, 0.8], hybrid: [0.5, 1] }))).toBe(
      "vector",
    );
  });
});

it("is committed as the reports beside it write it", async () => {
  expect(readFileSync(comparisonFile, "utf8")).toBe(await renderComparison(readReports()));
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
