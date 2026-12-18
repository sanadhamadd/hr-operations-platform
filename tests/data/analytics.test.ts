import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The access modules are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

import {
  answerRate,
  answerRateMinimum,
  helpfulnessByFaq,
  questionOutcomesByWeek,
  unhelpfulFaqIds,
} from "@/lib/data/access/analytics";
import { ReadRefused } from "@/lib/data/access/people";
import { readTimeLimitMs } from "@/lib/data/access/read-limits";
import {
  analyticsWindow,
  banded,
  bandedTotal,
  underFive,
} from "@/lib/data/internal/analytics/banding";
import {
  answerRatePipeline,
  helpfulPipeline,
  outcomesPipeline,
} from "@/lib/data/internal/analytics/pipelines";
import { getDatabase } from "@/lib/data/internal/client";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { DataUnavailable, type Capabilities } from "@/lib/data/internal/policy";

import type { TestDatabase } from "./support";
import {
  addMember,
  addOrg,
  capsFor,
  idFactory,
  sessionFor,
  useAppDatabase,
} from "./access/fixtures";

/*
 * HR's question figures against the real container, from synthetic anonymous records written
 * straight into the questions collection: no words, no askers. `now` is fixed on a Wednesday, so
 * the window is the twelve weeks from Monday 21 September 2026 to Monday 14 December 2026
 * (excluded).
 */

const now = new Date("2026-12-16T10:30:00Z");
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const firstWeek = day("2026-09-21");
const currentWeek = day("2026-12-14");

let db: TestDatabase;
let root: Db;
let hr: Capabilities;
let employee: Capabilities;
let newId: () => unknown;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const org = await addOrg(root);
  hr = await capsFor(sessionFor((await addMember(root, org, { role: "hr" })).authUserId));
  employee = await capsFor(sessionFor((await addMember(root, org)).authUserId));
  newId = await idFactory(root);
});

afterAll(async () => {
  await db?.drop();
});

beforeEach(async () => {
  await root.collection(collections.questions).deleteMany({});
  // The reads take the time from the clock alone; only Date is faked, so the driver's timers run.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Seed = {
  on: Date;
  outcome?: "answered" | "possible" | "not_answered" | "sent_to_hr";
  faqId?: unknown;
  offered?: boolean;
  helpful?: boolean;
  /** The day the yes or no was given; the day asked unless said. */
  markedOn?: Date;
};

/** Anonymous question records, as the question service writes them, `times` of each. */
async function seed(record: Seed, times = 1): Promise<void> {
  const outcome = record.outcome ?? "not_answered";
  const faqId = record.faqId ?? newId();
  const docs: Document[] = Array.from({ length: times }, () => ({
    _id: randomUUID(),
    askedOn: record.on,
    outcome,
    ...(outcome === "answered" ? { faqId } : {}),
    ...(outcome === "possible" || record.offered ? { candidateIds: [faqId] } : {}),
    ...(record.helpful === undefined
      ? {}
      : { helpful: record.helpful, helpfulOn: record.markedOn ?? record.on }),
  }));
  if (docs.length > 0) await root.collection(collections.questions).insertMany(docs);
}

describe("banding", () => {
  it("shows nothing for zero, under 5 without a number below five, and the count from five", () => {
    expect([0, 3, 5, 7].map(banded)).toEqual([
      null,
      { count: null, countBand: "under_5" },
      { count: 5, countBand: "5_or_more" },
      { count: 7, countBand: "5_or_more" },
    ]);
    expect(banded(4)).toBe(underFive);
    for (const odd of [-1, 2.5, Number.NaN]) expect(banded(odd)).toBeNull();
  });

  it("totals exactly only when no cell is under five, so a hidden cell cannot be worked out", () => {
    expect(bandedTotal([7, 0, 5, 0])).toEqual({ count: 12 });
    expect(bandedTotal([0, 0, 0, 0])).toEqual({ count: 0 });
    expect(bandedTotal([7, 3, 5, 0])).toEqual({ atLeast: 12 });
    expect(bandedTotal([1, 0, 0, 0])).toEqual({ atLeast: 0 });
    expect(bandedTotal([7, 3, 5, 0])).not.toEqual({ count: 15 });
  });

  it("counts the twelve complete ISO weeks before the current one", () => {
    const window = analyticsWindow(now);
    expect(window.weekStarts).toHaveLength(12);
    expect(window.from).toEqual(firstWeek);
    expect(window.to).toEqual(currentWeek);
    expect(window.weekStarts.every((start) => start.getUTCDay() === 1)).toBe(true);
    // Monday at midnight starts a new week; Sunday's last moment does not.
    expect(analyticsWindow(day("2026-12-14")).to).toEqual(currentWeek);
    expect(analyticsWindow(new Date("2026-12-13T23:59:59Z")).to).toEqual(day("2026-12-07"));
    // Across a year end: 1 January 2027 is a Friday, in the week of Monday 28 December.
    const newYear = analyticsWindow(new Date("2027-01-01T12:00:00Z"));
    expect(newYear.to).toEqual(day("2026-12-28"));
    expect(newYear.weekStarts.at(-1)).toEqual(day("2026-12-21"));
  });
});

describe("questions by week and outcome", () => {
  it("bands each cell and each week's total, over the twelve complete weeks only", async () => {
    // The first week: 7 answered, 3 possible, 5 sent to HR; a later week: 5 not answered.
    await seed({ on: day("2026-09-21"), outcome: "answered" }, 7);
    await seed({ on: day("2026-09-27"), outcome: "possible" }, 3);
    await seed({ on: day("2026-09-23"), outcome: "sent_to_hr" }, 5);
    await seed({ on: day("2026-11-02"), outcome: "not_answered" }, 5);
    // Outside the window: the week before it, and the current week.
    await seed({ on: day("2026-09-20"), outcome: "answered" }, 9);
    await seed({ on: currentWeek, outcome: "answered" }, 9);
    await seed({ on: day("2026-12-16"), outcome: "answered" }, 9);

    const weeks = await questionOutcomesByWeek(hr);
    expect(weeks.map((week) => week.weekStart)).toEqual(analyticsWindow(now).weekStarts);
    expect(weeks[0]).toEqual({
      weekStart: firstWeek,
      outcomes: {
        answered: { count: 7, countBand: "5_or_more" },
        possible: { count: null, countBand: "under_5" },
        not_answered: null,
        sent_to_hr: { count: 5, countBand: "5_or_more" },
      },
      total: { atLeast: 12 },
    });
    const november = weeks.find((week) => week.weekStart.getTime() === day("2026-11-02").getTime());
    expect(november?.total).toEqual({ count: 5 });
    const empty = weeks.filter((week) => week !== weeks[0] && week !== november);
    expect(empty).toHaveLength(10);
    for (const week of empty) {
      expect(Object.values(week.outcomes)).toEqual([null, null, null, null]);
      expect(week.total).toEqual({ count: 0 });
    }
    // No day, no id: the only date is each week's Monday.
    expect(JSON.stringify(weeks)).not.toMatch(/2026-09-2[3-7]|"_id"|"id"|faqId|groupId/);
  });

  it("counts a question once whatever else it holds", async () => {
    await seed({ on: day("2026-10-06"), outcome: "answered", helpful: true }, 5);
    await seed({ on: day("2026-10-06"), outcome: "answered", offered: true }, 5);
    const weeks = await questionOutcomesByWeek(hr);
    const week = weeks.find((row) => row.weekStart.getTime() === day("2026-10-05").getTime());
    expect(week?.outcomes.answered).toEqual({ count: 10, countBand: "5_or_more" });
    expect(week?.total).toEqual({ count: 10 });
  });
});

describe("the answer rate", () => {
  /** Every cell of every week five or more: 5 answered outright and 5 not answered a week. */
  async function exactWeeks(): Promise<void> {
    for (const start of analyticsWindow(now).weekStarts) {
      await seed({ on: start, outcome: "answered" }, 5);
      await seed({ on: start, outcome: "not_answered" }, 5);
    }
  }

  it("is not shown for fewer than twenty questions in the window", async () => {
    expect(answerRateMinimum).toBe(20);
    await seed({ on: day("2026-10-12"), outcome: "answered" }, 19);
    await seed({ on: currentWeek, outcome: "answered" }, 5);
    expect(await answerRate(hr)).toEqual({ enough: false, reason: "too_few" });
  });

  it("is not shown while a weekly cell is under five, since the rate would give away its sum", async () => {
    // 20 answered in one week and 1 not answered in another: the weekly table shows the 20 and
    // "under 5"; a 95% answered rate of 21 asks would pin the hidden cell at exactly 1.
    await seed({ on: day("2026-10-12"), outcome: "answered" }, 20);
    await seed({ on: day("2026-10-19"), outcome: "not_answered" }, 1);
    expect(await answerRate(hr)).toEqual({ enough: false, reason: "small_weeks" });
  });

  it("splits answered outright from after a choice, as whole percentages, when both are five or more", async () => {
    await exactWeeks();
    await seed({ on: day("2026-10-12"), outcome: "answered", offered: true }, 5);
    // 125 asks: 60 answered outright, 5 after a choice.
    expect(await answerRate(hr)).toEqual({
      enough: true,
      answered: { percent: 52 },
      split: { outright: { percent: 48 }, afterChoice: { percent: 4 } },
    });
  });

  it("shows only the answered rate when a part is under five, so neither part can be subtracted", async () => {
    // 60 asks, 30 answered: 27 outright and 3 after a choice. Shown apart, 45% of 60 pins the 27,
    // and the 30 answered in the weekly table gives the hidden 3 by subtraction.
    for (const [index, start] of analyticsWindow(now).weekStarts.slice(0, 6).entries()) {
      const afterChoice = index < 3 ? 1 : 0;
      await seed({ on: start, outcome: "answered" }, 5 - afterChoice);
      await seed({ on: start, outcome: "answered", offered: true }, afterChoice);
      await seed({ on: start, outcome: "not_answered" }, 5);
    }
    const weeks = await questionOutcomesByWeek(hr);
    expect(weeks.slice(0, 6).every((week) => week.outcomes.answered?.count === 5)).toBe(true);
    expect(await answerRate(hr)).toEqual({
      enough: true,
      answered: { percent: 50 },
      split: null,
    });
  });

  it("counts only answered questions, and shows a part of none as 0%", async () => {
    await exactWeeks();
    await seed({ on: day("2026-10-12"), outcome: "possible" }, 5);
    await seed({ on: day("2026-10-12"), outcome: "sent_to_hr", offered: true }, 5);
    // 130 asks, 60 answered outright, none after a choice.
    expect(await answerRate(hr)).toEqual({
      enough: true,
      answered: { percent: 46 },
      split: { outright: { percent: 46 }, afterChoice: { percent: 0 } },
    });
  });
});

describe("whether answers helped", () => {
  it("bands yes and no apart per FAQ, leaving out FAQs with neither", async () => {
    const [helped, mixed, silent] = [newId(), newId(), newId()];
    await seed({ on: day("2026-10-20"), outcome: "answered", faqId: helped, helpful: true }, 6);
    await seed({ on: day("2026-10-20"), outcome: "answered", faqId: mixed, helpful: true }, 2);
    await seed({ on: day("2026-10-21"), outcome: "answered", faqId: mixed, helpful: false }, 5);
    await seed({ on: day("2026-10-21"), outcome: "answered", faqId: silent }, 9);
    // Outside the window, never counted.
    await seed({ on: currentWeek, outcome: "answered", faqId: helped, helpful: false }, 7);
    const ids = [helped, mixed, silent].map(String);
    expect(await helpfulnessByFaq(hr, ids)).toEqual({
      [String(helped)]: { yes: { count: 6, countBand: "5_or_more" }, no: null },
      [String(mixed)]: {
        yes: { count: null, countBand: "under_5" },
        no: { count: 5, countBand: "5_or_more" },
      },
    });
  });

  it("counts each answer in the week it was given, so a week that has ended never changes", async () => {
    const faqId = newId();
    // Asked before the window, answered no within it: counted.
    await seed(
      {
        on: day("2026-09-01"),
        outcome: "answered",
        faqId,
        helpful: false,
        markedOn: day("2026-10-05"),
      },
      5,
    );
    // Asked within the window, answered yes this week: not counted until this week has ended.
    await seed(
      { on: day("2026-10-05"), outcome: "answered", faqId, helpful: true, markedOn: currentWeek },
      6,
    );
    expect(await helpfulnessByFaq(hr, [String(faqId)])).toEqual({
      [String(faqId)]: { yes: null, no: { count: 5, countBand: "5_or_more" } },
    });
    vi.setSystemTime(new Date("2026-12-21T00:00:00Z"));
    expect(await helpfulnessByFaq(hr, [String(faqId)])).toEqual({
      [String(faqId)]: {
        yes: { count: 6, countBand: "5_or_more" },
        no: { count: 5, countBand: "5_or_more" },
      },
    });
  });

  it("does not name an FAQ unhelpful at the moment of its fifth no, only once that week ends", async () => {
    const faqId = newId();
    await seed({ on: day("2026-12-01"), outcome: "answered", faqId, helpful: false }, 4);
    await seed(
      { on: day("2026-12-01"), outcome: "answered", faqId, helpful: false, markedOn: currentWeek },
      1,
    );
    expect(await unhelpfulFaqIds(hr, [String(faqId)])).toEqual([]);
    vi.setSystemTime(new Date("2026-12-21T00:00:00Z"));
    expect(await unhelpfulFaqIds(hr, [String(faqId)])).toEqual([String(faqId)]);
  });

  it("names an FAQ as unhelpful at five no answers in the window, not at four", async () => {
    const [four, five] = [newId(), newId()];
    await seed({ on: day("2026-11-10"), outcome: "answered", faqId: four, helpful: false }, 4);
    await seed({ on: currentWeek, outcome: "answered", faqId: four, helpful: false }, 3);
    await seed({ on: day("2026-11-10"), outcome: "answered", faqId: five, helpful: false }, 5);
    expect(await unhelpfulFaqIds(hr, [String(four), String(five)])).toEqual([String(five)]);
  });

  it("ignores malformed, repeated and surplus ids", async () => {
    const faqId = newId();
    await seed({ on: day("2026-11-10"), outcome: "answered", faqId, helpful: false }, 5);
    const many = Array.from({ length: 200 }, () => String(newId()));
    expect(await unhelpfulFaqIds(hr, [...many, String(faqId)])).toEqual([]);
    expect(
      await unhelpfulFaqIds(hr, ["nope", 7, null, String(faqId), String(faqId)] as never),
    ).toEqual([String(faqId)]);
    expect(await helpfulnessByFaq(hr, "faqs" as never)).toEqual({});
  });
});

/** The driver's collection class, so a spy sees every collection getDatabase() hands out. */
const questionsPrototype = () =>
  Object.getPrototypeOf(getDatabase().collection(collections.questions)) as {
    aggregate: (...args: unknown[]) => unknown;
  };

describe("who may read the figures", () => {
  it("refuses everyone but HR before any read", async () => {
    const aggregate = vi.spyOn(questionsPrototype(), "aggregate");
    for (const read of [
      () => questionOutcomesByWeek(employee),
      () => answerRate(employee),
      () => helpfulnessByFaq(employee, [String(newId())]),
      () => unhelpfulFaqIds(employee, [String(newId())]),
    ]) {
      await expect(read()).rejects.toBeInstanceOf(ReadRefused);
    }
    expect(aggregate).not.toHaveBeenCalled();
  });
});

describe("the read time limit", () => {
  it("caps every pipeline with maxTimeMS", async () => {
    // Enough questions, every weekly cell five or more, so the answer rate runs both its reads.
    for (const start of analyticsWindow(now).weekStarts) await seed({ on: start }, 5);
    const aggregate = vi.spyOn(questionsPrototype(), "aggregate");
    await questionOutcomesByWeek(hr);
    await answerRate(hr);
    await helpfulnessByFaq(hr, [String(newId())]);
    await unhelpfulFaqIds(hr, [String(newId())]);
    // The answer rate reads the weekly cells first, to check none is under five.
    expect(aggregate).toHaveBeenCalledTimes(5);
    for (const call of aggregate.mock.calls) {
      expect(call[1]).toEqual({ maxTimeMS: readTimeLimitMs });
    }
  });

  it("turns a read past the limit into DataUnavailable", async () => {
    const timedOut = Object.assign(new Error("operation exceeded time limit"), { code: 50 });
    vi.spyOn(questionsPrototype(), "aggregate").mockImplementation(() => {
      throw timedOut;
    });
    for (const read of [
      () => questionOutcomesByWeek(hr),
      () => answerRate(hr),
      () => helpfulnessByFaq(hr, [String(newId())]),
      () => unhelpfulFaqIds(hr, [String(newId())]),
    ]) {
      await expect(read()).rejects.toBeInstanceOf(DataUnavailable);
    }
  });
});

describe("each pipeline's plan", () => {
  /** Every value of `key` anywhere in the explain output. */
  const valuesOf = (plan: unknown, key: string): unknown[] => {
    if (Array.isArray(plan)) return plan.flatMap((item) => valuesOf(item, key));
    if (plan === null || typeof plan !== "object") return [];
    return Object.entries(plan).flatMap(([name, value]) =>
      name === key ? [value] : valuesOf(value, key),
    );
  };
  const explain = (pipeline: Document[]) =>
    root.collection(collections.questions).aggregate(pipeline).explain("executionStats");

  beforeEach(async () => {
    // 300 questions in the window, 200 outside it; a third answered, some with a yes or no.
    const faqIds = [newId(), newId(), newId()];
    for (let week = 0; week < 12; week++) {
      const on = new Date(firstWeek.getTime() + week * 7 * 86_400_000);
      for (const [index, faqId] of faqIds.entries()) {
        await seed({ on, outcome: "answered", faqId, helpful: index === 0 }, 5);
        await seed({ on, outcome: "answered", faqId }, 3);
      }
      await seed({ on, outcome: "not_answered" }, 1);
    }
    await seed(
      { on: day("2026-06-01"), outcome: "answered", faqId: faqIds[0], helpful: true },
      100,
    );
    await seed({ on: currentWeek, outcome: "not_answered" }, 100);
  });

  it("counts by week and outcome from askedOn_outcome alone, reading no document", async () => {
    const plan = await explain(outcomesPipeline(analyticsWindow(now)));
    const text = JSON.stringify(plan);
    expect(text).toContain('"indexName":"askedOn_outcome"');
    expect(text).not.toContain("COLLSCAN");
    expect(valuesOf(plan, "totalDocsExamined").length).toBeGreaterThan(0);
    expect(Math.max(...valuesOf(plan, "totalDocsExamined").map(Number))).toBe(0);
  });

  it("reads the answer rate by askedOn_outcome, no more documents than the window holds", async () => {
    const window = analyticsWindow(now);
    const inWindow = await root
      .collection(collections.questions)
      .countDocuments({ askedOn: { $gte: window.from, $lt: window.to } });
    expect(inWindow).toBe(300);
    const plan = await explain(answerRatePipeline(window));
    const text = JSON.stringify(plan);
    expect(text).toContain('"indexName":"askedOn_outcome"');
    expect(text).not.toContain("COLLSCAN");
    expect(Math.max(...valuesOf(plan, "totalDocsExamined").map(Number))).toBeLessThanOrEqual(
      inWindow * 1.1,
    );
  });

  it("reads helpfulness by the partial faqId_helpful_helpfulOn index, only questions with an answer", async () => {
    const window = analyticsWindow(now);
    const faqIds = await root.collection(collections.questions).distinct("faqId");
    const withAnswer = await root.collection(collections.questions).countDocuments({
      faqId: { $in: faqIds },
      helpful: { $exists: true },
      helpfulOn: { $gte: window.from, $lt: window.to },
    });
    expect(withAnswer).toBe(180);
    const plan = await explain(helpfulPipeline(faqIds as never, window));
    const text = JSON.stringify(plan);
    expect(text).toContain('"indexName":"faqId_helpful_helpfulOn"');
    expect(text).not.toContain("COLLSCAN");
    expect(Math.max(...valuesOf(plan, "totalDocsExamined").map(Number))).toBeLessThanOrEqual(
      withAnswer * 1.1,
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
