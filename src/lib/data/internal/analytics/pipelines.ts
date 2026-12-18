import type { Document, ObjectId } from "mongodb";

/*
 * The aggregation pipelines behind HR's question figures, kept apart from access/analytics.ts so
 * their explain tests run exactly what the access functions run. Each starts with a $match on an
 * indexed prefix of the questions collection: askedOn_outcome for the weekly table and the answer
 * rate, faqId_helpful_helpfulOn (partial, only questions with a yes or no) for helpfulness. Each
 * counts what never changes once a week has ended: how a question was asked, and the day a yes or
 * no was given, so a figure read once and read again later can never be told apart.
 */

/** The window's records: asked on or after `from`, before `to`. */
const inWindow = (window: { from: Date; to: Date }): Document => ({
  askedOn: { $gte: window.from, $lt: window.to },
});

/**
 * What a question was when it was asked, which nothing done later changes: answered outright,
 * offered (the match gave FAQs to choose from) or not answered. Settling a possible match moves its
 * outcome to answered or sent to HR, but it keeps the FAQs it offered, so it stays offered here.
 */
export const askedAs = ["answered", "offered", "not_answered"] as const;

/** The pipeline behind the weekly table and the answer rate, with its index named for the explain test. */
export function outcomesPipeline(window: { from: Date; to: Date }): Document[] {
  const offered = { $gt: [{ $size: { $ifNull: ["$candidateIds", []] } }, 0] };
  return [
    { $match: inWindow(window) },
    {
      $group: {
        _id: {
          week: {
            $dateTrunc: { date: "$askedOn", unit: "week", startOfWeek: "monday", timezone: "UTC" },
          },
          askedAs: {
            $switch: {
              branches: [
                { case: offered, then: "offered" },
                { case: { $eq: ["$outcome", "answered"] }, then: "answered" },
              ],
              default: "not_answered",
            },
          },
        },
        count: { $sum: 1 },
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
