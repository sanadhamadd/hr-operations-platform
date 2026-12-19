import type { Document, ObjectId } from "mongodb";

/*
 * The count behind HR's "answered from an older version" figures, as a pipeline only: it connects
 * to nothing and reads nothing. access/faqs.ts runs it after its own HR check, with its time limit,
 * and the data tests explain it as it runs.
 */

/**
 * Answered questions of the FAQs named, asked on or after `since`, counted by FAQ and by the FAQ
 * version their answer recorded (absent when the answer recorded no citations).
 */
export function staleAnswerPipeline(ids: readonly ObjectId[], since: Date): Document[] {
  return [
    { $match: { faqId: { $in: [...ids] }, askedOn: { $gte: since }, outcome: "answered" } },
    {
      $group: {
        _id: { faqId: "$faqId", version: { $arrayElemAt: ["$citations.version", 0] } },
        count: { $sum: 1 },
      },
    },
  ];
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
