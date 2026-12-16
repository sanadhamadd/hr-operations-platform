import { describe, expect, it } from "vitest";

import { bands, checkedBands } from "./bands";
import {
  contrasts,
  guardNames,
  guards,
  loweringGuards,
  lowerOnly,
  type Band,
  type Ranked,
} from "./guards";

const faq = (id: string, score: number, status: Ranked["status"] = "active"): Ranked => ({
  kind: "faq",
  id,
  score,
  status,
});
const section = (id: string, score: number): Ranked => ({ kind: "policy_section", id, score });

describe("lowerOnly", () => {
  const all: Band[] = ["low", "possible", "high"];
  it.each(all.flatMap((band) => all.map((cap) => [band, cap] as const)))(
    "never raises %s with a %s cap",
    (band, cap) => {
      const result = lowerOnly(band, cap);
      expect(all.indexOf(result)).toBeLessThanOrEqual(all.indexOf(band));
      expect(result).toBe(all.indexOf(cap) < all.indexOf(band) ? cap : band);
    },
  );
});

describe("the contrast guard", () => {
  it.each([
    "sick leave days per year, not annual leave",
    "how much leave does the father get, not the mother",
    "Leave for the birth mother, NOT paternity",
    "not the mother but the father",
    "parental leave rather than maternity leave",
    "unpaid leave instead of holiday",
    "leave other than annual leave",
    "why isn't overtime paid",
    "why isn’t overtime paid",
    "why aren't contractors covered",
    "not just maternity, only shared leave",
  ])("lowers %j", (question) => {
    expect(contrasts(question)).toBe(true);
  });

  it.each([
    "I'm not sure how many days I have",
    "how much notice do I give",
    "nothing came through on my payslip",
    "I cannot log in",
    "taking leave without pay",
    "what happens to annual leave I don't use",
  ])("leaves %j alone", (question) => {
    expect(contrasts(question)).toBe(false);
  });
});

describe("the guards", () => {
  it("let a clear leader through", () => {
    expect(loweringGuards("how many days", [faq("a", 0.95), faq("b", 0.85)])).toEqual([]);
  });

  it("lower a top FAQ that leads by less than the margin", () => {
    expect(loweringGuards("how many days", [faq("a", 0.95), faq("b", 0.92)])).toEqual(["margin"]);
  });

  it("count a policy section against the margin", () => {
    expect(loweringGuards("how many days", [faq("a", 0.95), section("s", 0.93)])).toEqual([
      "margin",
    ]);
  });

  it("lower an FAQ that a policy section outranks", () => {
    expect(loweringGuards("how many days", [section("s", 0.99), faq("a", 0.9)])).toEqual([
      "section_first",
    ]);
  });

  it("lower a contrasting question and an FAQ whose answer may be out of date", () => {
    expect(loweringGuards("sick days, not holidays", [faq("a", 0.95)])).toEqual(["contrast"]);
    expect(loweringGuards("how many days", [faq("a", 0.95, "needs_review")])).toEqual([
      "needs_review",
    ]);
  });

  it("have nothing to lower without an FAQ", () => {
    expect(loweringGuards("how many days", [section("s", 0.99)])).toEqual([]);
  });

  it("are named, and their patterns compile", () => {
    expect(guardNames).toEqual(["margin", "section_first", "contrast", "needs_review"]);
    for (const pattern of guards.contrast) expect(() => new RegExp(pattern)).not.toThrow();
  });
});

describe("the bands", () => {
  it("are valid as configured", () => {
    expect(checkedBands(bands)).toBe(bands);
  });

  it.each([
    { model: "m", high: 0.8, possible: 0.8 },
    { model: "m", high: 0.7, possible: 0.8 },
    { model: "m", high: 1.2, possible: 0.8 },
    { model: "m", high: null, possible: -0.1 },
  ])("refuse %j", (value) => {
    expect(() => checkedBands(value)).toThrow();
  });

  it("allow an empty high band", () => {
    expect(checkedBands({ model: "m", high: null, possible: 0.8 }).high).toBeNull();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
