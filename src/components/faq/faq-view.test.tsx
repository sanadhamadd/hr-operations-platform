import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { FaqGroups, FaqView, groupFaqs, linksOf, linkTo, type LinkedPolicy } from "./faq-view";

const leave: LinkedPolicy = {
  id: "64b7f0c2a1b2c3d4e5f60701",
  slug: "annual-leave",
  title: "Annual leave",
  sections: [{ sectionId: "1a2b3c4d5e6f7a8b", heading: "Booking" }],
};
const expenses: LinkedPolicy = {
  id: "64b7f0c2a1b2c3d4e5f60702",
  slug: "expenses",
  title: "Expenses",
  sections: [{ sectionId: "9f8e7d6c5b4a3921", heading: "Claims" }],
};
const unpublished = "64b7f0c2a1b2c3d4e5f60703";
const faq = (id: string, policyIds: string[], sectionId = "1a2b3c4d5e6f7a8b") => ({
  id,
  question: `Question ${id}`,
  answer: "First line.\nSecond line.\n\nNext paragraph.",
  linkedSections: policyIds.map((policyId) => ({ policyId, sectionId })),
});

describe("FAQ links", () => {
  it("lead to the section's anchor on the published policy page", () => {
    expect(linkTo({ policyId: leave.id, sectionId: "1a2b3c4d5e6f7a8b" }, [leave])).toEqual({
      href: "/policies/annual-leave#s-1a2b3c4d5e6f7a8b",
      label: "Annual leave: Booking",
    });
  });

  it("lead to the policy without an anchor when the section is no longer published", () => {
    expect(linkTo({ policyId: leave.id, sectionId: "0000000000000000" }, [leave])).toEqual({
      href: "/policies/annual-leave",
      label: "Annual leave",
    });
  });

  it("are left out for a policy that is not published, and not repeated", () => {
    expect(linkTo({ policyId: unpublished, sectionId: "1a2b3c4d5e6f7a8b" }, [leave])).toBeNull();
    const twice = faq("a1", [leave.id, leave.id, unpublished]);
    expect(linksOf(twice, [leave]).map((link) => link.href)).toEqual([
      "/policies/annual-leave#s-1a2b3c4d5e6f7a8b",
    ]);
  });
});

describe("FAQ groups", () => {
  it("group by the first published linked policy, by title, with General last", () => {
    const faqs = [
      faq("a1", [unpublished, expenses.id]),
      faq("a2", []),
      faq("a3", [leave.id]),
      faq("a4", [unpublished]),
      faq("a5", [expenses.id, leave.id]),
    ];
    expect(
      groupFaqs(faqs, [expenses, leave]).map((group) => [
        group.title,
        group.faqs.map((entry) => entry.id),
      ]),
    ).toEqual([
      ["Annual leave", ["a3"]],
      ["Expenses", ["a1", "a5"]],
      ["General", ["a2", "a4"]],
    ]);
  });

  it("show each question linked to its page, its answer and its section links", () => {
    const html = renderToStaticMarkup(
      <FaqGroups faqs={[faq("64b7f0c2a1b2c3d4e5f607aa", [leave.id])]} policies={[leave]} />,
    ).replaceAll("<!-- -->", "");
    expect(html).toContain('<h2 id="g-64b7f0c2a1b2c3d4e5f60701">Annual leave</h2>');
    expect(html).toContain('href="/faq/64b7f0c2a1b2c3d4e5f607aa"');
    expect(html).toContain(
      "<p><span>First line.</span><span><br/>Second line.</span></p><p><span>Next paragraph.</span></p>",
    );
    expect(html).toContain('href="/policies/annual-leave#s-1a2b3c4d5e6f7a8b"');
  });

  it("say when there is nothing to show", () => {
    expect(renderToStaticMarkup(<FaqGroups faqs={[]} policies={[]} />)).toContain(
      "There are no questions to show yet.",
    );
  });
});

describe("one FAQ", () => {
  it("shows markup in its text as text", () => {
    const html = renderToStaticMarkup(
      <FaqView
        faq={{
          id: "a1",
          question: "<b>Q</b>",
          answer: '<script>alert("x")</script>',
          linkedSections: [],
        }}
        policies={[]}
      />,
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain('aria-label="Policy sections"');
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
