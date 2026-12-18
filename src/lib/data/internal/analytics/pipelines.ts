import type { Document, ObjectId } from "mongodb";

/*
 * The aggregation pipelines behind HR's question figures, kept apart from access/analytics.ts so
 * their explain tests run exactly what the access functions run. Each starts with a $match on an
 * indexed prefix of the questions collection: askedOn_outcome for the weekly figures and the
 * answer rate, faqId_helpful_helpfulOn (partial, only questions with a yes or no) for helpfulness.
 */

/** The window's records: asked on or after `from`, before `to`. */
const inWindow = (window: { from: Date; to: Date }): Document => ({
  askedOn: { $gte: window.from, $lt: window.to },
});

/** The pipeline behind questionOutcomesByWeek, with its index named for the explain test. */
export function outcomesPipeline(window: { from: Date; to: Date }): Document[] {
  return [
    { $match: inWindow(window) },
    {
      $group: {
        _id: {
          week: {
            $dateTrunc: { date: "$askedOn", unit: "week", startOfWeek: "monday", timezone: "UTC" },
          },
          outcome: "$outcome",
        },
        count: { $sum: 1 },
      },
    },
  ];
}

/** The pipeline behind answerRate, with its index named for the explain test. */
export function answerRatePipeline(window: { from: Date; to: Date }): Document[] {
  // A possible match settled as answered keeps the FAQs it offered; one answered outright has none.
  const offered = { $gt: [{ $size: { $ifNull: ["$candidateIds", []] } }, 0] };
  const answered = { $eq: ["$outcome", "answered"] };
  return [
    { $match: inWindow(window) },
    {
      $group: {
        _id: null,
        asks: { $sum: 1 },
        outright: { $sum: { $cond: [{ $and: [answered, { $not: [offered] }] }, 1, 0] } },
        afterChoice: { $sum: { $cond: [{ $and: [answered, offered] }, 1, 0] } },
      },
    },
  ];
}

/** The pipeline behind the helpfulness figures, with its index named for the explain test. */
export function helpfulPipeline(ids: ObjectId[], window: { from: Date; to: Date }): Document[] {
  return [
    // By the day the answer was given, not the day asked: a yes or no may come weeks after the
    // question, and counted by the day asked it would change a week that has already ended.
    // `helpful: { $exists: true }` matches the partial index's filter, so the index serves it.
    {
      $match: {
        faqId: { $in: ids },
        helpful: { $exists: true },
        helpfulOn: { $gte: window.from, $lt: window.to },
      },
    },
    { $group: { _id: { faqId: "$faqId", helpful: "$helpful" }, count: { $sum: 1 } } },
  ];
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
