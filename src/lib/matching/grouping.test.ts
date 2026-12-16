import { describe, expect, it } from "vitest";

import { bands } from "./bands";
import { assertGroupingModel, checkedGrouping, grouping, normalisedQuestion } from "./grouping";

describe("the join threshold", () => {
  it("is off by default, for the local model", () => {
    // The same local model as the bands; the evaluation checks both against the model itself.
    expect(grouping).toEqual({ model: bands.model, joinThreshold: null });
    expect(checkedGrouping(grouping)).toBe(grouping);
    expect(checkedGrouping({ model: "m", joinThreshold: 0.8 }).joinThreshold).toBe(0.8);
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
