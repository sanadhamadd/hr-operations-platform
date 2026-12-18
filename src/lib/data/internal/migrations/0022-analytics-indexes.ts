import type { Db } from "mongodb";

import { collections } from "../collections";
import { ensureIndexes } from "./helpers";
import type { Migration } from "./types";

export const analyticsIndexesMigration: Migration = {
  id: 22,
  name: "index questions for HR's weekly figures and each FAQ's helpful answers",
  async up(db: Db) {
    // HR's analytics count questions by week and outcome from the index alone, and each FAQ's yes
    // and no answers, by the day each was given, from an index holding only the questions that
    // have one.
    await ensureIndexes(db.collection(collections.questions), [
      { name: "askedOn_outcome", key: { askedOn: 1, outcome: 1 } },
      {
        name: "faqId_helpful_helpfulOn",
        key: { faqId: 1, helpful: 1, helpfulOn: 1 },
        partialFilterExpression: { helpful: { $exists: true } },
      },
    ]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
