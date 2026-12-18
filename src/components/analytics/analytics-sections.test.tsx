import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { HelpfulnessTable, OlderAnswers } from "./analytics-sections";

/* What the analytics page says when HR's FAQ list is longer than a figure reads. */

const faqs = (n: number) =>
  Array.from({ length: n }, (_, index) => ({
    id: index.toString(16).padStart(24, "0"),
    question: `FAQ ${index}`,
  }));

const text = (element: React.ReactElement) =>
  renderToStaticMarkup(element)
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/g, " ")
    .replace(/\s+/g, " ");

describe("the helpfulness note past the 200 FAQs it reads", () => {
  it("names the total below the FAQ list's limit", () => {
    const shown = text(<HelpfulnessTable faqs={faqs(200)} helpfulness={{}} limited={205} />);
    expect(shown).toContain("Showing the first 200 FAQs of 205; the rest are not counted here.");
  });

  it("says at least 500 when the FAQ list stopped at its limit", () => {
    const shown = text(<HelpfulnessTable faqs={faqs(200)} helpfulness={{}} limited={500} />);
    expect(shown).toContain(
      "Showing the first 200 FAQs of at least 500; the rest are not counted here.",
    );
  });

  it("says nothing when every FAQ is read", () => {
    const shown = text(<HelpfulnessTable faqs={faqs(150)} helpfulness={{}} limited={null} />);
    expect(shown).not.toContain("Showing the first");
  });
});

describe("the older-answers note at the FAQ list's limit", () => {
  it("says the FAQs past the first 500 are left out", () => {
    const shown = text(<OlderAnswers faqs={faqs(500)} stale={{}} />);
    expect(shown).toContain(
      "At least 500 FAQs: older answers are shown for the first 500; any past them are left out.",
    );
  });

  it("says nothing below it", () => {
    expect(text(<OlderAnswers faqs={faqs(499)} stale={{}} />)).not.toContain("At least 500");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
