import { describe, expect, it } from "vitest";

import {
  everySection,
  flaggableFilter,
  noneStale,
  staleLinksOf,
  staleSectionIds,
  staleSections,
} from "./stale-sections";

const section = (sectionId: string, heading = "Heading", body = "Body.") => ({
  sectionId,
  heading,
  body,
});
const a = "aaaaaaaaaaaaaaaa";
const b = "bbbbbbbbbbbbbbbb";
const c = "cccccccccccccccc";

describe("stale sections", () => {
  it("are none on a first publish, or when nothing changed", () => {
    expect(staleSectionIds(null, [section(a)])).toEqual([]);
    expect(staleSectionIds([section(a), section(b)], [section(b), section(a)])).toEqual([]);
  });

  it("are the sections whose heading or body changed, or that were removed", () => {
    const published = [section(a), section(b), section(c)];
    expect(staleSectionIds(published, [section(a, "New"), section(b)])).toEqual([a, c]);
    expect(
      staleSectionIds(published, [section(a), section(b, "Heading", "New."), section(c)]),
    ).toEqual([b]);
  });

  it("ignore a section the draft adds", () => {
    expect(staleSectionIds([section(a)], [section(a), section(b)])).toEqual([]);
  });

  it("select unmerged FAQs linking one of them in the policy", () => {
    expect(flaggableFilter("policy", [a])).toEqual({
      status: { $in: ["active", "needs_review"] },
      linkedSections: { $elemMatch: { policyId: "policy", sectionId: { $in: [a] } } },
    });
  });

  it("pick an FAQ's links to the stale sections of this policy only", () => {
    const policy = { equals: (other: unknown) => other === "p1" };
    const links = [
      { policyId: "p1", sectionId: a },
      { policyId: "p2", sectionId: a },
      { policyId: "p1", sectionId: b },
    ];
    expect(staleLinksOf(links, policy, [a])).toEqual([{ policyId: "p1", sectionId: a }]);
  });
});

describe("a publish whose earlier version cannot be read", () => {
  it("makes every section stale, never none", () => {
    expect(staleSections(true, null, [section(a)])).toBe(everySection);
    expect(noneStale(everySection)).toBe(false);
  });

  it("is told apart from a first publish and from an ordinary one", () => {
    expect(staleSections(false, null, [section(a)])).toEqual([]);
    expect(noneStale(staleSections(false, null, [section(a)]))).toBe(true);
    expect(staleSections(true, [section(a), section(b)], [section(a)])).toEqual([b]);
  });

  it("selects every unmerged FAQ linking the policy, and every link to it", () => {
    expect(flaggableFilter("policy", everySection)).toEqual({
      status: { $in: ["active", "needs_review"] },
      linkedSections: { $elemMatch: { policyId: "policy" } },
    });
    const policy = { equals: (other: unknown) => other === "p1" };
    const links = [
      { policyId: "p1", sectionId: a },
      { policyId: "p2", sectionId: b },
      { policyId: "p1", sectionId: c },
    ];
    expect(staleLinksOf(links, policy, everySection)).toEqual([
      { policyId: "p1", sectionId: a },
      { policyId: "p1", sectionId: c },
    ]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
