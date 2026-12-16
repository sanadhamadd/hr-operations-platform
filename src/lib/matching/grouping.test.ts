import { describe, expect, it } from "vitest";

import { bands } from "./bands";
import { assertGroupingModel, checkedGrouping, grouping, normalisedQuestion } from "./grouping";

describe("the join threshold", () => {
  it("is for the local model, as a score above 0 and at most 1", () => {
    // The same local model as the bands; the evaluation checks both against the model itself.
    expect(grouping.model).toBe(bands.model);
    expect(checkedGrouping(grouping)).toBe(grouping);
  });

  it("refuses a score outside (0, 1] or no model", () => {
    for (const joinThreshold of [0, -0.1, 1.01, Number.NaN]) {
      expect(() => checkedGrouping({ model: "m", joinThreshold })).toThrow(/join threshold/);
    }
    expect(() => checkedGrouping({ model: "", joinThreshold: 0.9 })).toThrow(/model/);
  });

  it("refuses vectors of another model", () => {
    expect(() => assertGroupingModel(grouping, "fake-words-v1")).toThrow(/not for vectors/);
    expect(() => assertGroupingModel(grouping, bands.model)).not.toThrow();
  });
});

describe("the words two questions must share", () => {
  it("ignore case, spacing, curly quotes and closing punctuation", () => {
    expect(normalisedQuestion("  Can I  take ‘leave’ ?! ")).toBe("can i take 'leave'");
    expect(normalisedQuestion("Ｌｅａｖｅ")).toBe("leave");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
