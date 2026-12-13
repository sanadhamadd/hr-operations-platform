import { describe, expect, it } from "vitest";

import { flaggableFilter, staleLinksOf, staleSectionIds } from "./stale-sections";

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

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
