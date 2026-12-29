import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AnswerRate, OutcomeWeek } from "@/lib/data/access/analytics";
import type { QuestionGroupListing } from "@/lib/data/access/questions";

const mocks = vi.hoisted(() => ({
  requireHrAccess: vi.fn(),
  questionOutcomesByWeek: vi.fn(),
  answerRate: vi.fn(),
  helpfulnessByFaq: vi.fn(),
  listFaqsForHr: vi.fn(),
  staleAnswerCounts: vi.fn(),
  questionGroups: vi.fn(),
}));

vi.mock("server-only", () => ({}));
// The data layer's outage, which the real orUnavailable checks for; nothing else counts as one.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));
vi.mock("@/lib/data/internal/policy", () => outage);
vi.mock("@/lib/auth/session", () => ({ requireHrAccess: mocks.requireHrAccess }));
vi.mock("@/lib/data/access/analytics", () => ({
  questionOutcomesByWeek: mocks.questionOutcomesByWeek,
  answerRate: mocks.answerRate,
  helpfulnessByFaq: mocks.helpfulnessByFaq,
}));
vi.mock("@/lib/data/access/faqs", () => ({
  listFaqsForHr: mocks.listFaqsForHr,
  staleAnswerCounts: mocks.staleAnswerCounts,
}));
vi.mock("@/lib/data/access/questions", () => ({ questionGroups: mocks.questionGroups }));

const page = (await import("./page")).default as () => Promise<ReactElement>;

const capabilities = { isHr: true };
const viewer = { userId: "00000000-0000-4000-8000-000000000001", capabilities };
const under5 = { count: null, countBand: "under_5" } as const;
const exact = (count: number) => ({ count, countBand: "5_or_more" }) as const;
const faqId = (n: number) => n.toString(16).padStart(24, "0");

/** Twelve Mondays from 21 September 2026, each with the figures given for it or none. */
function weeksWith(rows: Partial<Record<number, Omit<OutcomeWeek, "weekStart">>>): OutcomeWeek[] {
  return Array.from({ length: 12 }, (_, index) => ({
    weekStart: new Date(Date.UTC(2026, 8, 21 + index * 7)),
    ...(rows[index] ?? {
      outcomes: { answered: null, offered: null, not_answered: null },
      total: { count: 0 },
    }),
  }));
}

const group = (id: string, count: number | null, words: string | null, updated: string) =>
  ({
    id,
    state: "open",
    count,
    countBand: count === null ? "under_5" : "5_or_more",
    createdOn: new Date("2026-09-01T00:00:00Z"),
    updatedOn: new Date(updated),
    representative: words,
  }) satisfies QuestionGroupListing;

const render = async () => renderToStaticMarkup(await page());

/** The markup's text, dates removed, so every number left is a figure or the page's own words. */
function figuresText(html: string): string {
  return html
    .replace(/<time[^>]*>[^<]*<\/time>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z]+;|&#\d+;/g, " ");
}

/** The section whose heading has `id`, as markup. */
function section(html: string, id: string): string {
  const start = html.indexOf(`aria-labelledby="${id}"`);
  expect(start, id).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</section>", start));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireHrAccess.mockResolvedValue(viewer);
  mocks.questionOutcomesByWeek.mockResolvedValue(
    weeksWith({
      0: {
        outcomes: { answered: exact(7), offered: under5, not_answered: exact(5) },
        total: { atLeast: 12 },
      },
      1: {
        outcomes: { answered: exact(5), offered: exact(6), not_answered: null },
        total: { count: 11 },
      },
      2: {
        outcomes: { answered: under5, offered: null, not_answered: under5 },
        total: { atLeast: 0 },
      },
    }),
  );
  mocks.answerRate.mockResolvedValue({ enough: true, answeredOutright: { percent: 48 } });
  mocks.questionGroups.mockResolvedValue([
    group("g1", null, "Can I carry over leave?", "2026-12-10T00:00:00Z"),
    group("g2", 9, "How do I claim mileage?", "2026-11-01T00:00:00Z"),
    group("g3", null, null, "2026-12-12T00:00:00Z"),
    group("g4", 6, "<b>Who signs my timesheet?</b>", "2026-12-01T00:00:00Z"),
  ]);
  mocks.listFaqsForHr.mockResolvedValue([
    { id: faqId(1), question: "How do I book leave?" },
    { id: faqId(2), question: "Where is the travel policy?" },
    { id: faqId(3), question: "Who approves overtime?" },
  ]);
  mocks.helpfulnessByFaq.mockResolvedValue({
    [faqId(1)]: { yes: exact(8), no: under5 },
    [faqId(3)]: { yes: null, no: exact(5) },
  });
  mocks.staleAnswerCounts.mockResolvedValue({ [faqId(2)]: under5, [faqId(3)]: exact(6) });
});

describe("the analytics page", () => {
  it("checks HR access before reading anything", async () => {
    mocks.requireHrAccess.mockRejectedValue(new Error("ACCESS_DENIED"));
    await expect(render()).rejects.toThrow("ACCESS_DENIED");
    for (const read of [
      mocks.questionOutcomesByWeek,
      mocks.answerRate,
      mocks.questionGroups,
      mocks.listFaqsForHr,
      mocks.helpfulnessByFaq,
      mocks.staleAnswerCounts,
    ]) {
      expect(read).not.toHaveBeenCalled();
    }
  });

  it("has one heading, Analytics, and reads every figure with the viewer's capabilities", async () => {
    const html = await render();
    expect(html.match(/<h1[^>]*>/g)).toHaveLength(1);
    expect(html).toMatch(/<h1[^>]*>Analytics<\/h1>/);
    expect(mocks.questionOutcomesByWeek).toHaveBeenCalledWith(capabilities);
    expect(mocks.answerRate).toHaveBeenCalledWith(capabilities);
    expect(mocks.questionGroups).toHaveBeenCalledWith(capabilities, { state: "open" });
    expect(mocks.helpfulnessByFaq).toHaveBeenCalledWith(capabilities, [
      faqId(1),
      faqId(2),
      faqId(3),
    ]);
    expect(mocks.staleAnswerCounts).toHaveBeenCalledWith(capabilities, [
      faqId(1),
      faqId(2),
      faqId(3),
    ]);
  });

  it("shows each week as plain text: blank for none, under 5, the count, and at least a total", async () => {
    const weekly = section(await render(), "weekly-questions");
    expect(weekly).not.toMatch(/<svg|<canvas|<img/);
    const rows = [...weekly.matchAll(/<tr>(.*?)<\/tr>/g)].map(([, row]) =>
      [...row!.matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g)].map(([, cell]) =>
        cell!.replace(/<[^>]+>/g, ""),
      ),
    );
    expect(rows[0]).toEqual(["Week", "Answered outright", "Offered", "Not answered", "Total"]);
    expect(rows.slice(1, 5)).toEqual([
      ["Week of 21 September 2026", "7", "under 5", "5", "at least 12"],
      ["Week of 28 September 2026", "5", "6", "", "11"],
      ["Week of 5 October 2026", "under 5", "", "under 5", "not shown"],
      ["Week of 12 October 2026", "", "", "", ""],
    ]);
    expect(rows).toHaveLength(13);
    expect(weekly).toContain('<time dateTime="2026-09-21">');
  });

  it("says how weeks are counted and that offered covers whatever became of the question", async () => {
    const text = figuresText(section(await render(), "weekly-questions")).replace(/\s+/g, " ");
    expect(text).toContain("Weeks run from Monday to Sunday (UTC)");
    expect(text).toContain("the current week is counted once it ends");
    expect(text).toContain(
      "counts every question shown FAQs to choose from, whatever became of it: an FAQ chosen, sent to HR, or still open",
    );
    expect(text).toContain("shown as \u201cunder 5\u201d without a number");
  });

  it("says under 5 in every figure section", async () => {
    const html = await render();
    for (const id of ["weekly-questions", "unanswered-topics", "helpfulness", "older-answers"]) {
      expect(figuresText(section(html, id)), id).toContain("under 5");
    }
  });

  it("never shows a number from 1 to 4 outside a date, for counts of 0, 3, 5 and 7", async () => {
    // Each figure as the data layer bands it: nothing for 0, under 5 for 3, the count from 5.
    const band = (n: number) => (n === 0 ? null : n < 5 ? under5 : exact(n));
    const counts = [0, 3, 5, 7];
    const cells = (week: number) => counts.map((_, i) => band(counts[(week + i) % 4]!));
    mocks.questionOutcomesByWeek.mockResolvedValue(
      weeksWith(
        Object.fromEntries(
          counts.map((_, week) => {
            const [answered, offered, notAnswered] = cells(week);
            const raw = [0, 1, 2].map((i) => counts[(week + i) % 4]!);
            return [
              week,
              {
                outcomes: { answered: answered!, offered: offered!, not_answered: notAnswered! },
                total: raw.includes(3)
                  ? { atLeast: raw.filter((n) => n >= 5).reduce((a, b) => a + b, 0) }
                  : { count: raw.reduce((a, b) => a + b, 0) },
              },
            ];
          }),
        ),
      ),
    );
    mocks.questionGroups.mockResolvedValue(
      counts.map((n, i) => group(`g${i}`, band(n)?.count ?? null, `Topic ${i}`, "2026-12-01")),
    );
    mocks.helpfulnessByFaq.mockResolvedValue({
      [faqId(1)]: { yes: band(3), no: band(7) },
      [faqId(3)]: { yes: band(5), no: band(0) },
    });
    mocks.staleAnswerCounts.mockResolvedValue({ [faqId(2)]: band(3), [faqId(3)]: band(7) });
    mocks.answerRate.mockResolvedValue({ enough: true, answeredOutright: { percent: 52 } });
    const text = figuresText(await render()).replace(/Topic \d/g, "Topic");
    expect(text).toContain("under 5");
    expect(text).toMatch(/\b7\b/);
    expect(text).toMatch(/\b5\b/);
    expect(text.match(/\b[1-4]\b/g)).toBeNull();
  });

  it("shows the share answered outright", async () => {
    const rate = figuresText(section(await render(), "answer-rate"));
    expect(rate).toContain("48% of questions were answered outright.");
  });

  it.each<[AnswerRate, string]>([
    [
      { enough: false, reason: "too_few" },
      "Not shown: fewer than 20 questions were asked in the last 12 weeks",
    ],
    [
      { enough: false, reason: "small_weeks" },
      "Not shown: in at least one week, one kind of question was asked fewer than 5 times, and a percentage would reveal how many.",
    ],
  ])("says in plain words why the rate is withheld: %o", async (rate, words) => {
    mocks.answerRate.mockResolvedValue(rate);
    const shown = figuresText(section(await render(), "answer-rate"));
    expect(shown).toContain(words);
    expect(shown).not.toContain("%");
  });

  it("lists open topics with a count first, then under 5 by most recent, as plain text", async () => {
    const topics = section(await render(), "unanswered-topics");
    const cells = [...topics.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, cell]) => cell);
    expect(cells).toEqual([
      "How do I claim mileage?",
      "9",
      "&lt;b&gt;Who signs my timesheet?&lt;/b&gt;",
      "6",
      "The words are no longer kept.",
      "under 5",
      "Can I carry over leave?",
      "under 5",
    ]);
    expect(topics).toContain('href="/admin/questions"');
  });

  it("shows at most ten topics", async () => {
    mocks.questionGroups.mockResolvedValue(
      Array.from({ length: 12 }, (_, index) =>
        group(`g${index}`, 5 + index, `Topic ${index + 5}`, "2026-12-01T00:00:00Z"),
      ),
    );
    const topics = section(await render(), "unanswered-topics");
    expect(topics.match(/<tr>/g)).toHaveLength(11);
    expect(topics).toContain("Topic 16");
    expect(topics).not.toContain("Topic 6<");
  });

  it("shows yes and no per FAQ, linked, leaving out FAQs with no replies", async () => {
    const helpful = section(await render(), "helpfulness");
    expect(helpful).toContain(`href="/admin/faq/${faqId(1)}"`);
    expect(helpful).not.toContain("Where is the travel policy?");
    const cells = [...helpful.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, cell]) =>
      cell!.replace(/<[^>]+>/g, ""),
    );
    expect(cells).toEqual([
      "How do I book leave?",
      "8",
      "under 5",
      "Who approves overtime?",
      "",
      "5",
    ]);
    expect(helpful).not.toContain("Showing the first");
  });

  it("reads helpfulness for the first 200 FAQs and says so when there are more", async () => {
    mocks.listFaqsForHr.mockResolvedValue(
      Array.from({ length: 205 }, (_, index) => ({ id: faqId(index + 1), question: `Q${index}` })),
    );
    mocks.helpfulnessByFaq.mockResolvedValue({});
    const html = await render();
    expect(mocks.helpfulnessByFaq.mock.calls[0]![1]).toHaveLength(200);
    expect(mocks.staleAnswerCounts.mock.calls[0]![1]).toHaveLength(205);
    expect(figuresText(section(html, "helpfulness"))).toContain(
      "Showing the first 200 FAQs of 205; the rest are not counted here.",
    );
  });

  it("shows answers from an older version per FAQ", async () => {
    const older = section(await render(), "older-answers");
    const cells = [...older.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, cell]) =>
      cell!.replace(/<[^>]+>/g, ""),
    );
    expect(cells).toEqual([
      "Where is the travel policy?",
      "under 5",
      "Who approves overtime?",
      "6",
    ]);
  });

  it("says when there is nothing to show", async () => {
    mocks.questionGroups.mockResolvedValue([]);
    mocks.helpfulnessByFaq.mockResolvedValue({});
    mocks.staleAnswerCounts.mockResolvedValue({});
    const html = await render();
    expect(section(html, "unanswered-topics")).toContain("No open topics.");
    expect(section(html, "helpfulness")).toContain("No replies yet.");
    expect(section(html, "older-answers")).toContain("None.");
  });

  it.each([
    ["weekly-questions", ["questionOutcomesByWeek"]],
    ["answer-rate", ["answerRate"]],
    ["unanswered-topics", ["questionGroups"]],
    ["helpfulness", ["helpfulnessByFaq"]],
    ["older-answers", ["staleAnswerCounts"]],
    ["helpfulness", ["listFaqsForHr"]],
  ] as const)(
    "shows %s as not available when its read fails, and the rest still renders",
    async (id, failing) => {
      for (const name of failing) mocks[name].mockRejectedValue(new outage.DataUnavailable());
      const html = await render();
      expect(section(html, id)).toContain("Not available right now.");
      const sections = ["weekly-questions", "answer-rate", "unanswered-topics"].filter(
        (other) => other !== id,
      );
      for (const other of sections) {
        expect(section(html, other), other).not.toContain("Not available right now.");
      }
      if (failing[0] === "listFaqsForHr") {
        expect(section(html, "older-answers")).toContain("Not available right now.");
        expect(mocks.helpfulnessByFaq).not.toHaveBeenCalled();
      }
    },
  );
});

describe("the analytics page and a real bug", () => {
  it.each([
    "questionOutcomesByWeek",
    "answerRate",
    "questionGroups",
    "listFaqsForHr",
    "helpfulnessByFaq",
    "staleAnswerCounts",
  ] as const)("throws it on from %s, never shown as an outage", async (name) => {
    const bug = new TypeError("x is undefined");
    mocks[name].mockRejectedValue(bug);
    await expect(render()).rejects.toBe(bug);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
