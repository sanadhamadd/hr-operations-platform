import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

// The request's headers, as the browser sent them; only origin, host and sec-fetch-site are read.
let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));

const calls: string[] = [];
const capabilities = { authUserId: "member" };
vi.mock("@/lib/auth/session", () => ({
  requireEmployeeAccess: async () => {
    calls.push("session");
    return { capabilities };
  },
}));

const askQuestion = vi.fn();
const settleQuestion = vi.fn();
const markQuestionHelpful = vi.fn();
vi.mock("@/lib/data/access/ask", () => ({
  askQuestion: (...args: unknown[]) => askQuestion(...args),
  settleQuestion: (...args: unknown[]) => settleQuestion(...args),
  markQuestionHelpful: (...args: unknown[]) => markQuestionHelpful(...args),
}));

// The answer's passages come built and checked from the data layer: the action reads no policy.
const policyReads = vi.fn();
vi.mock("@/lib/data/access/policies", () => ({
  listPublishedPolicies: (...args: unknown[]) => policyReads(...args),
  getPublishedPolicy: (...args: unknown[]) => policyReads(...args),
  getPublishedPolicyById: (...args: unknown[]) => policyReads(...args),
}));

const { askAction, markAction, settleAction } = await import("./actions");

/*
 * The ask box's actions with the ask itself stubbed at the data layer's edge: the origin check
 * comes first, then the session, then the form, and the browser gets exactly the keys of each
 * result, whatever else the data layer returns.
 */

const sameSite = () =>
  new Headers({
    origin: "http://127.0.0.1:3000",
    host: "127.0.0.1:3000",
    "sec-fetch-site": "same-origin",
  });

/** A form whose reads are logged, so a test can see they come after the session check. */
function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  const get = data.get.bind(data);
  data.get = (name: string) => {
    calls.push(`form:${name}`);
    return get(name);
  };
  return data;
}

const policyId = "64b7f0c2a1b2c3d4e5f60720";
const versionId = "64b7f0c2a1b2c3d4e5f60721";
// Each answer arrives with fields the browser must never see.
const answer = (id: string) => ({
  faq: {
    id,
    version: 4,
    question: `Question ${id}?`,
    answer: "<b>Twenty-five</b> days.",
    underReview: true,
    status: "needs_review",
    score: 0.91,
  },
  passages: [
    {
      policyId,
      slug: "leave",
      title: "Leave",
      versionId,
      sectionId: "0123456789abcdef",
      heading: "Carry-over",
      body: "Up to five days carry over.",
    },
  ],
  // The suggested form, with fields the browser must never see beside its title and page.
  form: { slug: "leave-request", title: "Request leave", formId: "f1", audiences: ["all"] },
  citations: [
    { kind: "faq", id, version: 4 },
    { kind: "policy_section", policyId, versionId, sectionId: "0123456789abcdef" },
  ],
});
const shown = (id: string) => ({
  id,
  question: `Question ${id}?`,
  answer: "<b>Twenty-five</b> days.",
  underReview: true,
  passages: [
    {
      title: "Leave",
      heading: "Carry-over",
      body: "Up to five days carry over.",
      href: "/policies/leave#s-0123456789abcdef",
    },
  ],
  form: { title: "Request leave", href: "/forms/leave-request" },
});

beforeEach(() => {
  calls.length = 0;
  requestHeaders = sameSite();
  askQuestion.mockReset();
  settleQuestion.mockReset();
  markQuestionHelpful.mockReset();
  policyReads.mockReset();
});

describe("asking", () => {
  it("refuses a post from another site before the session or the form", async () => {
    requestHeaders = new Headers({ origin: "https://evil.example", host: "127.0.0.1:3000" });
    expect(await askAction(null, form({ question: "How much leave?" }))).toEqual({
      kind: "forbidden",
    });
    expect(calls).toEqual([]);
    expect(askQuestion).not.toHaveBeenCalled();
  });

  it("checks the session before it reads the question", async () => {
    askQuestion.mockResolvedValue({ kind: "out_of_scope" });
    await askAction(null, form({ question: "How much leave?" }));
    expect(calls).toEqual(["session", "form:question"]);
    expect(askQuestion).toHaveBeenCalledWith(capabilities, "How much leave?");
  });

  it.each([
    [
      "answered",
      { kind: "answered", questionId: "q0", answer: answer("a"), band: "high" },
      { kind: "answered", questionId: "q0", faq: shown("a") },
    ],
    [
      "possible",
      {
        kind: "possible",
        questionId: "q1",
        answers: [answer("a"), answer("b")],
        loweredBy: ["margin"],
      },
      { kind: "possible", questionId: "q1", faqs: [shown("a"), shown("b")] },
    ],
    [
      "clarify",
      { kind: "clarify", passages: answer("a").passages, groupId: "g1" },
      { kind: "clarify", passages: shown("a").passages },
    ],
    ["out_of_scope", { kind: "out_of_scope", groupId: "g1" }, { kind: "out_of_scope" }],
    ["invalid", { kind: "invalid", reason: "too_long" }, { kind: "invalid", reason: "too_long" }],
    ["limit", { kind: "limit", limit: 30, count: 30 }, { kind: "limit", limit: 30 }],
    ["busy", { kind: "busy" }, { kind: "busy" }],
    ["crowded", { kind: "crowded" }, { kind: "crowded" }],
    ["unavailable", { kind: "unavailable" }, { kind: "unavailable" }],
  ])("returns %s with exactly its own keys", async (_kind, from, expected) => {
    askQuestion.mockResolvedValue(from);
    const result = await askAction(null, form({ question: "How much leave?" }));
    expect(result).toEqual(expected);
    expect(JSON.stringify(result)).not.toMatch(
      /needs_review|score|band|loweredBy|group|count|version|citation|policyId|sectionId|slug|formId|audiences/,
    );
    expect(policyReads).not.toHaveBeenCalled();
  });

  it("sends no form when the answer suggests none the asker may use", async () => {
    askQuestion.mockResolvedValue({
      kind: "answered",
      questionId: "q0",
      answer: { ...answer("a"), form: null },
    });
    const result = await askAction(null, form({ question: "How much leave?" }));
    expect(result).toEqual({
      kind: "answered",
      questionId: "q0",
      faq: { ...shown("a"), form: null },
    });
  });

  it("sends underReview as a plain boolean, true only for true", async () => {
    for (const [value, expected] of [
      [true, true],
      [false, false],
      ["yes", false],
      [1, false],
      [undefined, false],
    ] as const) {
      const from = answer("a");
      askQuestion.mockResolvedValue({
        kind: "answered",
        questionId: "q0",
        answer: { ...from, faq: { ...from.faq, underReview: value } },
      });
      const result = await askAction(null, form({ question: "How much leave?" }));
      expect(result.kind === "answered" && result.faq.underReview).toBe(expected);
    }
  });

  it("shows an ask that failed as unavailable, logging no words of it", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    askQuestion.mockRejectedValue(new Error("Failed on 'secret words'"));
    expect(await askAction(null, form({ question: "secret words" }))).toEqual({
      kind: "unavailable",
    });
    expect(JSON.stringify(logged.mock.calls)).not.toContain("secret");
    logged.mockRestore();
  });
});

describe("settling a possible match", () => {
  it("passes the chosen FAQ only as the asker's choice, and only for a yes", async () => {
    settleQuestion.mockResolvedValue({ kind: "settled", choice: "answered" });
    expect(
      await settleAction(null, form({ questionId: "q1", choice: "answered", faqId: "b" })),
    ).toEqual({ kind: "settled", choice: "answered" });
    expect(settleQuestion).toHaveBeenLastCalledWith(capabilities, "q1", "answered", "b");
    expect(calls[0]).toBe("session");

    settleQuestion.mockResolvedValue({ kind: "settled", choice: "sent_to_hr" });
    await settleAction(null, form({ questionId: "q1", choice: "sent_to_hr", faqId: "b" }));
    expect(settleQuestion).toHaveBeenLastCalledWith(capabilities, "q1", "sent_to_hr", undefined);
  });

  it.each(["busy", "unavailable"] as const)(
    "passes a settle that failed for a moment on as %s, with no other key",
    async (kind) => {
      settleQuestion.mockResolvedValue({ kind, why: "held" });
      expect(await settleAction(null, form({ questionId: "q1", choice: "sent_to_hr" }))).toEqual({
        kind,
      });
    },
  );

  it("shows a refused settle plainly, without the reason", async () => {
    settleQuestion.mockResolvedValue({ kind: "refused", why: "not offered" });
    expect(
      await settleAction(null, form({ questionId: "q1", choice: "answered", faqId: "zzz" })),
    ).toEqual({ kind: "refused" });
  });

  it("refuses a post from another site", async () => {
    requestHeaders = new Headers({ origin: "https://evil.example", host: "127.0.0.1:3000" });
    expect(await settleAction(null, form({ questionId: "q1", choice: "sent_to_hr" }))).toEqual({
      kind: "forbidden",
    });
    expect(settleQuestion).not.toHaveBeenCalled();
  });
});

describe("saying whether an answer answered it", () => {
  it("checks the origin, then the session, then reads the question id and the yes or no", async () => {
    markQuestionHelpful.mockResolvedValue({ kind: "marked", helpful: true });
    expect(await markAction(null, form({ questionId: "q1", helpful: "yes" }))).toEqual({
      kind: "marked",
      helpful: true,
    });
    expect(calls).toEqual(["session", "form:questionId", "form:helpful"]);
    expect(markQuestionHelpful).toHaveBeenLastCalledWith(capabilities, "q1", true);

    markQuestionHelpful.mockResolvedValue({ kind: "marked", helpful: false, at: "2026-12-18" });
    expect(await markAction(null, form({ questionId: "q1", helpful: "no" }))).toEqual({
      kind: "marked",
      helpful: false,
    });
    expect(markQuestionHelpful).toHaveBeenLastCalledWith(capabilities, "q1", false);
  });

  it("passes anything but yes or no as no answer, for the data layer to refuse", async () => {
    markQuestionHelpful.mockResolvedValue({ kind: "refused" });
    for (const helpful of ["true", "Yes", "1", ""]) {
      expect(await markAction(null, form({ questionId: "q1", helpful }))).toEqual({
        kind: "refused",
      });
      expect(markQuestionHelpful).toHaveBeenLastCalledWith(capabilities, "q1", undefined);
    }
  });

  it("shows a refused or failed mark plainly, without the reason or any words", async () => {
    markQuestionHelpful.mockResolvedValue({ kind: "refused", why: "another member" });
    expect(await markAction(null, form({ questionId: "q1", helpful: "yes" }))).toEqual({
      kind: "refused",
    });
    markQuestionHelpful.mockResolvedValue({ kind: "unavailable" });
    expect(await markAction(null, form({ questionId: "q1", helpful: "yes" }))).toEqual({
      kind: "unavailable",
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    markQuestionHelpful.mockRejectedValue(new Error("Failed on question q1"));
    expect(await markAction(null, form({ questionId: "q1", helpful: "yes" }))).toEqual({
      kind: "unavailable",
    });
    expect(JSON.stringify(logged.mock.calls)).not.toContain("q1");
    logged.mockRestore();
  });

  it("refuses a post from another site before the session or the form", async () => {
    requestHeaders = new Headers({ origin: "https://evil.example", host: "127.0.0.1:3000" });
    expect(await markAction(null, form({ questionId: "q1", helpful: "yes" }))).toEqual({
      kind: "forbidden",
    });
    expect(calls).toEqual([]);
    expect(markQuestionHelpful).not.toHaveBeenCalled();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
