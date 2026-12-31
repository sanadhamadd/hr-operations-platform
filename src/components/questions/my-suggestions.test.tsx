import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MySuggestion } from "@/lib/data/access/suggestions";

// Each withdraw form's answer, as useActionState would hold it after a post.
const answers = vi.hoisted(() => ({ result: null as unknown }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return { ...react, useActionState: (action: unknown) => [answers.result, action, false] };
});

const { MySuggestions } = await import("./my-suggestions");
const { withdrawSuggestionWords } = await import("@/components/faq/suggestion-results");

/*
 * The member's suggestions on My questions: which FAQ, its state, HR's reason while kept (as plain
 * text), and Withdraw on waiting ones only. The member's own words aren't shown again.
 */

const withdraw = vi.fn();
const suggestion = (change: Partial<MySuggestion> = {}): MySuggestion => ({
  id: "00000000-0000-4000-8000-000000000001",
  faqId: "64b7f0c2a1b2c3d4e5f60710",
  faqTitle: "How many days of leave?",
  state: "pending",
  createdAt: new Date("2026-12-17T10:00:00Z"),
  decisionNote: null,
  noteGone: false,
  ...change,
});
const render = (suggestions: MySuggestion[] | null) =>
  renderToStaticMarkup(<MySuggestions suggestions={suggestions} withdraw={withdraw} />);

beforeEach(() => {
  answers.result = null;
});

describe("my suggestions", () => {
  it("names each FAQ by a link, with its state and UTC day, and Withdraw only while waiting", () => {
    const html = render([
      suggestion(),
      suggestion({ id: "00000000-0000-4000-8000-000000000002", state: "approved" }),
      suggestion({ id: "00000000-0000-4000-8000-000000000003", state: "expired" }),
      suggestion({ id: "00000000-0000-4000-8000-000000000004", state: "withdrawn" }),
    ]);
    expect(html).toContain('id="my-suggestions"');
    expect(html).toContain('href="/faq/64b7f0c2a1b2c3d4e5f60710"');
    expect(html).toContain("Waiting for HR, suggested 17 December 2026");
    expect(html).toContain("Approved, suggested");
    expect(html).toContain("Expired: HR didn&#x27;t decide within 90 days");
    expect(html).toContain("Withdrawn, suggested");
    expect(html.match(/>Withdraw<\/button>/g)).toHaveLength(1);
    expect(html).toContain('value="00000000-0000-4000-8000-000000000001"');
  });

  it("shows HR's reason as plain text, or that it is no longer kept", () => {
    const shown = render([
      suggestion({ state: "rejected", decisionNote: "<b>Already</b> covered." }),
    ]);
    expect(shown).toContain("HR&#x27;s reason: &lt;b&gt;Already&lt;/b&gt; covered.");
    expect(shown).not.toContain("<b>");
    const gone = render([suggestion({ state: "rejected", noteGone: true })]);
    expect(gone).toContain("HR&#x27;s reason is no longer kept.");
  });

  it("says plainly when an FAQ can no longer be opened, with no link and no id", () => {
    const html = render([suggestion({ faqId: null, faqTitle: null, state: "approved" })]);
    expect(html).toContain("An FAQ you can no longer open");
    expect(html).not.toContain("<a");
    expect(html).not.toContain("/faq/");
    expect(html).not.toContain("64b7f0c2a1b2c3d4e5f60710");
  });

  it("says when there are none, and when they can't be reached", () => {
    expect(render([])).toContain("You haven&#x27;t suggested any changes to FAQs.");
    expect(render(null)).toContain("Your suggestions can&#x27;t be reached just now.");
  });

  it("answers a withdrawal with its fixed words, and drops the form once withdrawn", () => {
    answers.result = { kind: "not_pending" };
    expect(render([suggestion()])).toContain(
      withdrawSuggestionWords.not_pending.replace(/'/g, "&#x27;"),
    );
    answers.result = { kind: "withdrawn" };
    const html = render([suggestion()]);
    expect(html).toContain(withdrawSuggestionWords.withdrawn);
    expect(html).not.toContain(">Withdraw</button>");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
