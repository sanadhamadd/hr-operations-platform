import type { Db } from "mongodb";

import { collections } from "../collections";
import { ensureIndexes } from "./helpers";
import type { Migration } from "./types";

export const questionFaqIndexMigration: Migration = {
  id: 21,
  name: "index questions by FAQ and day, for HR's count of answers from older versions",
  async up(db: Db) {
    // HR's FAQ list counts each FAQ's recent answers; without this index the count reads every
    // question.
    await ensureIndexes(db.collection(collections.questions), [
      { name: "faqId_askedOn", key: { faqId: 1, askedOn: 1 } },
    ]);
  },
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
