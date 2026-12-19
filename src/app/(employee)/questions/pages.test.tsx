import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireEmployeeAccess: vi.fn(),
  myQuestions: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/session", () => ({ requireEmployeeAccess: mocks.requireEmployeeAccess }));
vi.mock("@/lib/data/access/questions", () => ({ myQuestions: mocks.myQuestions }));

const page = (await import("./page")).default as () => Promise<ReactElement>;
const html = async () => renderToStaticMarkup(await page());

const capabilities = { role: "employee" };
const question = (change: object = {}) => ({
  id: "00000000-0000-4000-8000-000000000001",
  text: "How do I <b>book</b> leave?",
  askedOn: new Date("2026-12-17T00:00:00Z"),
  outcome: "answered",
  answerChanged: false,
  answerGone: false,
  ...change,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireEmployeeAccess.mockResolvedValue({ capabilities });
  mocks.myQuestions.mockResolvedValue([]);
});

describe("my questions", () => {
  it("reads the member's own questions, with one heading", async () => {
    const markup = await html();
    expect(mocks.myQuestions).toHaveBeenCalledWith(capabilities);
    expect(markup.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(markup).toContain(">My questions</h1>");
    expect(markup).toContain("You have not asked any questions in the last 90 days.");
  });

  it("shows each question as plain text, with its outcome and UTC day", async () => {
    mocks.myQuestions.mockResolvedValue([
      question(),
      question({ id: "00000000-0000-4000-8000-000000000002", outcome: "sent_to_hr" }),
    ]);
    const markup = await html();
    expect(markup).toContain("How do I &lt;b&gt;book&lt;/b&gt; leave?");
    expect(markup).not.toContain("<b>");
    expect(markup).toContain("Answered, 17 December 2026");
    expect(markup).toContain("Sent to HR, 17 December 2026");
    expect(markup).not.toMatch(/changed|no longer available/);
  });

  // A newer version may carry no new words, as when HR only confirms an FAQ, so it is a "may".
  it("says when an answer may have changed, with a way to ask again", async () => {
    mocks.myQuestions.mockResolvedValue([question({ answerChanged: true })]);
    const markup = await html();
    expect(markup).toContain('This answer may have changed: <a href="/chat">ask again</a>.');
    expect(markup).not.toContain("This answer has changed");
    expect(markup).not.toContain("no longer available");
  });

  it("says when an answer is no longer available, and gone wins over changed", async () => {
    mocks.myQuestions.mockResolvedValue([question({ answerGone: true, answerChanged: true })]);
    const markup = await html();
    expect(markup).toContain("This answer is no longer available.");
    expect(markup).not.toContain("changed");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
