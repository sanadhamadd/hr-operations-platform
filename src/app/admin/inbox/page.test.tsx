import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { QuestionGroupListing } from "@/lib/data/access/questions";

const mocks = vi.hoisted(() => ({
  requireHrAccess: vi.fn(),
  unhelpfulFaqIds: vi.fn(),
  listFaqsForHr: vi.fn(),
  questionGroups: vi.fn(),
  hrQueue: vi.fn(),
}));

vi.mock("server-only", () => ({}));
// The data layer's outage, which the real orUnavailable checks for; nothing else counts as one.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));
vi.mock("@/lib/data/internal/policy", () => outage);
vi.mock("@/lib/auth/session", () => ({ requireHrAccess: mocks.requireHrAccess }));
vi.mock("@/lib/data/access/analytics", () => ({ unhelpfulFaqIds: mocks.unhelpfulFaqIds }));
vi.mock("@/lib/data/access/faqs", () => ({ listFaqsForHr: mocks.listFaqsForHr }));
vi.mock("@/lib/data/access/questions", () => ({ questionGroups: mocks.questionGroups }));
vi.mock("@/lib/data/access/approvals", () => ({ hrQueue: mocks.hrQueue }));

const page = (await import("./page")).default as () => Promise<ReactElement>;

const capabilities = { isHr: true };
const viewer = { userId: "00000000-0000-4000-8000-000000000001", capabilities };
const faqId = (n: number) => n.toString(16).padStart(24, "0");
const faq = (n: number, status: "active" | "needs_review" | "merged" = "active") => ({
  id: faqId(n),
  question: `FAQ question ${n}`,
  status,
  audiences: ["everyone"],
  number: n,
  updatedAt: new Date("2026-12-01T00:00:00Z"),
});

const group = (id: string, count: number | null, words: string | null, created: string) =>
  ({
    id,
    state: "open",
    count,
    countBand: count === null ? "under_5" : "5_or_more",
    createdOn: new Date(created),
    updatedOn: new Date(created),
    representative: words,
  }) satisfies QuestionGroupListing;

/** "no" answers per FAQ, as the read counts them over the last 12 complete weeks. */
let noAnswers: Map<string, number>;

const render = async () => renderToStaticMarkup(await page());

function section(html: string, id: string): string {
  const start = html.indexOf(`aria-labelledby="${id}"`);
  expect(start, id).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</section>", start));
}

const text = (html: string) =>
  html
    .replace(/<time[^>]*>[^<]*<\/time>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireHrAccess.mockResolvedValue(viewer);
  mocks.hrQueue.mockResolvedValue({ requests: [], full: false });
  mocks.questionGroups.mockResolvedValue([
    group("g1", null, "Can I carry over leave?", "2026-11-02T09:00:00Z"),
    group("g2", 9, "<i>How do I claim mileage?</i>", "2026-12-10T09:00:00Z"),
    group("g3", 6, null, "2026-12-01T09:00:00Z"),
  ]);
  mocks.listFaqsForHr.mockImplementation(async (_caps, filter: { status?: string } = {}) =>
    filter.status === "needs_review"
      ? [faq(2, "needs_review")]
      : [faq(1), faq(2, "needs_review"), faq(3), faq(4, "merged")],
  );
  noAnswers = new Map([
    [faqId(1), 4],
    [faqId(3), 5],
  ]);
  // The read's rule: five or more "no" answers; it takes at most 200 ids.
  mocks.unhelpfulFaqIds.mockImplementation(async (_caps, ids: string[]) => {
    if (ids.length > 200) throw new Error("more than 200 ids");
    return ids.filter((id) => (noAnswers.get(id) ?? 0) >= 5);
  });
});

describe("the HR inbox", () => {
  it("checks HR access before reading anything", async () => {
    mocks.requireHrAccess.mockRejectedValue(new Error("ACCESS_DENIED"));
    await expect(render()).rejects.toThrow("ACCESS_DENIED");
    expect(mocks.questionGroups).not.toHaveBeenCalled();
    expect(mocks.listFaqsForHr).not.toHaveBeenCalled();
    expect(mocks.unhelpfulFaqIds).not.toHaveBeenCalled();
  });

  it("has one heading and no forms", async () => {
    const html = await render();
    expect(html.match(/<h1[^>]*>/g)).toHaveLength(1);
    expect(html).toMatch(/<h1[^>]*>HR Inbox<\/h1>/);
    expect(html).not.toMatch(/<form|<button/);
  });

  it("lists open questions newest first, with banded counts and words as plain text", async () => {
    const open = section(await render(), "open-questions");
    const rows = [...open.matchAll(/<tr>(.*?)<\/tr>/g)]
      .slice(1)
      .map(([, row]) =>
        [...row!.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, cell]) =>
          cell!.replace(/<[^>]+>/g, ""),
        ),
      );
    expect(rows).toEqual([
      ["&lt;i&gt;How do I claim mileage?&lt;/i&gt;", "10 December 2026", "9"],
      ["The words are no longer kept.", "1 December 2026", "6"],
      ["Can I carry over leave?", "2 November 2026", "under 5"],
    ]);
    expect(mocks.questionGroups).toHaveBeenCalledWith(capabilities, { state: "open" });
    expect(open).toContain('href="/admin/questions"');
    expect(text(open)).toContain("under 5");
    expect(text(open).match(/\b[1-4]\b/g)).toBeNull();
  });

  it("lists the FAQs to review, linked", async () => {
    const review = section(await render(), "faqs-to-review");
    expect(mocks.listFaqsForHr).toHaveBeenCalledWith(capabilities, { status: "needs_review" });
    expect(review).toContain(`<a href="/admin/faq/${faqId(2)}">FAQ question 2</a>`);
    expect(review).toContain('href="/admin/faq?status=needs_review"');
  });

  it("lists an FAQ with five no answers as unhelpful, never one with four", async () => {
    const unhelpful = section(await render(), "unhelpful-answers");
    expect(unhelpful).toContain(`href="/admin/faq/${faqId(3)}"`);
    expect(unhelpful).not.toContain(faqId(1));
    expect(text(unhelpful)).toContain("over the last 12 complete weeks");
    // A merged FAQ no longer answers anyone, so it is not checked.
    expect(mocks.unhelpfulFaqIds).toHaveBeenCalledWith(capabilities, [
      faqId(1),
      faqId(2),
      faqId(3),
    ]);
  });

  it("checks every FAQ past the 200-id limit, in batches, so none is skipped", async () => {
    mocks.listFaqsForHr.mockImplementation(async (_caps, filter: { status?: string } = {}) =>
      filter.status ? [] : Array.from({ length: 450 }, (_, index) => faq(index + 1)),
    );
    noAnswers = new Map([[faqId(430), 6]]);
    const unhelpful = section(await render(), "unhelpful-answers");
    expect(mocks.unhelpfulFaqIds.mock.calls.map(([, ids]) => ids.length)).toEqual([200, 200, 50]);
    expect(mocks.unhelpfulFaqIds.mock.calls.flatMap(([, ids]) => ids)).toEqual(
      Array.from({ length: 450 }, (_, index) => faqId(index + 1)),
    );
    expect(unhelpful).toContain(`href="/admin/faq/${faqId(430)}"`);
    expect(unhelpful).not.toContain("Only the first");
  });

  it("says when the FAQ list stopped at its limit", async () => {
    mocks.listFaqsForHr.mockImplementation(async (_caps, filter: { status?: string } = {}) =>
      filter.status ? [] : Array.from({ length: 500 }, (_, index) => faq(index + 1)),
    );
    const unhelpful = text(section(await render(), "unhelpful-answers"));
    expect(mocks.unhelpfulFaqIds).toHaveBeenCalledTimes(3);
    expect(unhelpful).toContain("Only the first 500 FAQs are checked.");
  });

  it("shows the unhelpful queue as unavailable, never partial, when one batch fails", async () => {
    mocks.listFaqsForHr.mockImplementation(async (_caps, filter: { status?: string } = {}) =>
      filter.status ? [] : Array.from({ length: 450 }, (_, index) => faq(index + 1)),
    );
    noAnswers = new Map([[faqId(10), 5]]);
    mocks.unhelpfulFaqIds.mockImplementation(async (_caps, ids: string[]) => {
      if (ids.includes(faqId(401))) throw new outage.DataUnavailable();
      return ids.filter((id) => (noAnswers.get(id) ?? 0) >= 5);
    });
    const unhelpful = section(await render(), "unhelpful-answers");
    expect(unhelpful).toContain("Not available right now.");
    expect(unhelpful).not.toContain(faqId(10));
  });

  it("says nothing is waiting in each empty queue", async () => {
    mocks.questionGroups.mockResolvedValue([]);
    mocks.listFaqsForHr.mockResolvedValue([]);
    const html = await render();
    for (const id of ["open-questions", "faqs-to-review", "unhelpful-answers"]) {
      expect(section(html, id), id).toContain("Nothing waiting.");
    }
    expect(mocks.unhelpfulFaqIds).not.toHaveBeenCalled();
  });

  it.each([
    ["open-questions", () => mocks.questionGroups.mockRejectedValue(new outage.DataUnavailable())],
    [
      "faqs-to-review",
      () =>
        mocks.listFaqsForHr.mockImplementation(async (_caps, filter: { status?: string } = {}) => {
          if (filter.status) throw new outage.DataUnavailable();
          return [faq(3)];
        }),
    ],
    [
      "unhelpful-answers",
      () => mocks.unhelpfulFaqIds.mockRejectedValue(new outage.DataUnavailable()),
    ],
  ] as const)(
    "shows %s as not available when its read fails, the rest intact",
    async (id, fail) => {
      fail();
      const html = await render();
      for (const other of ["open-questions", "faqs-to-review", "unhelpful-answers"]) {
        const shown = section(html, other).includes("Not available right now.");
        expect(shown, other).toBe(other === id);
      }
    },
  );

  it.each([
    [199, false],
    [200, true],
  ])("with %i open groups, says whether there may be more: %s", async (n, note) => {
    mocks.questionGroups.mockResolvedValue(
      Array.from({ length: n }, (_, index) =>
        group(`g${index}`, 5, `Topic ${index}`, "2026-12-01T09:00:00Z"),
      ),
    );
    const open = text(section(await render(), "open-questions"));
    expect(open.includes("Showing the newest 200 open topics; there may be more.")).toBe(note);
  });

  it.each([
    [499, false],
    [500, true],
  ])("with %i FAQs to review, says whether there may be more: %s", async (n, note) => {
    mocks.listFaqsForHr.mockImplementation(async (_caps, filter: { status?: string } = {}) =>
      filter.status ? Array.from({ length: n }, (_, index) => faq(index + 1, "needs_review")) : [],
    );
    const review = text(section(await render(), "faqs-to-review"));
    expect(review.includes("Showing the first 500; there may be more.")).toBe(note);
  });
});

describe("the HR inbox and a real bug", () => {
  it.each([
    ["the requests to decide", () => mocks.hrQueue],
    ["the open questions", () => mocks.questionGroups],
    ["the FAQs", () => mocks.listFaqsForHr],
    ["the unhelpful answers", () => mocks.unhelpfulFaqIds],
  ] as const)("throws it on from %s, never shown as an outage", async (_label, mock) => {
    const bug = new TypeError("x is undefined");
    mock().mockRejectedValue(bug);
    await expect(page()).rejects.toBe(bug);
  });

  it("shows the requests to decide as not available in an outage, the rest intact", async () => {
    mocks.hrQueue.mockRejectedValue(new outage.DataUnavailable());
    const html = await render();
    expect(html).toContain("Not available right now.");
    expect(section(html, "open-questions")).not.toContain("Not available right now.");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
