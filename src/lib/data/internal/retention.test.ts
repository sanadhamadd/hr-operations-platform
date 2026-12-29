import { describe, expect, it } from "vitest";

import { keptUntil } from "./retention";

describe("keptUntil", () => {
  it.each([
    // Twelve months on, the same day and time.
    ["2027-03-01T09:20:00.000Z", "2028-03-01T09:20:00.000Z"],
    ["2031-01-31T12:00:00.000Z", "2032-01-31T12:00:00.000Z"],
    // 29 February is kept until the last day of the next February, never into March.
    ["2028-02-29T15:30:00.000Z", "2029-02-28T15:30:00.000Z"],
    ["2028-02-29T00:00:00.000Z", "2029-02-28T00:00:00.000Z"],
    ["2028-02-29T23:59:59.999Z", "2029-02-28T23:59:59.999Z"],
    // The days either side are unchanged.
    ["2028-02-28T15:30:00.000Z", "2029-02-28T15:30:00.000Z"],
    ["2028-03-01T00:00:00.000Z", "2029-03-01T00:00:00.000Z"],
    // Into a leap year, 28 February stays 28 February.
    ["2027-02-28T23:59:59.999Z", "2028-02-28T23:59:59.999Z"],
  ])("keeps a request ended at %s until %s", (ended, until) => {
    expect(keptUntil(new Date(ended)).toISOString()).toBe(until);
  });

  it("never keeps a later ending for less time than an earlier one", () => {
    const days = ["2028-02-27", "2028-02-28", "2028-02-29", "2028-03-01"].map((day) =>
      keptUntil(new Date(`${day}T12:00:00Z`)).getTime(),
    );
    expect(days).toEqual([...days].sort((a, b) => a - b));
  });

  it("leaves its argument unchanged", () => {
    const ended = new Date("2028-02-29T15:30:00Z");
    keptUntil(ended);
    expect(ended.toISOString()).toBe("2028-02-29T15:30:00.000Z");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
