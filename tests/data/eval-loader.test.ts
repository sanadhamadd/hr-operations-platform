import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { keywordSearch } from "@/lib/data/access/retrieval";
import { collections } from "@/lib/data/internal/collections";

import type { EvalSet } from "../eval/set";
import { assertFreshEvalDatabase, loadEvalStore, type EvalStore } from "./eval-loader";
import { createTestDatabase } from "./support";

// The access modules are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * The evaluation loader on a tiny set: it refuses any database but a fresh evaluation one, loads
 * through the content service and the indexer, and searches as each asker would.
 */

const tiny: EvalSet = {
  name: "tiny",
  version: "000000000000",
  policies: [
    {
      slug: "parking-rules",
      title: "Parking",
      sections: [{ heading: "Bicycles", body: "Bicycle racks are in the basement garage." }],
    },
  ],
  faqs: [
    {
      label: "kitchen",
      question: "Who cleans the office kitchen?",
      answer: "Cleaners come every evening.",
      phrasings: ["kitchen rota"],
      audiences: ["all"],
    },
    {
      label: "probation",
      question: "How do I confirm probation for a report?",
      answer: "Complete the probation form.",
      phrasings: [],
      audiences: ["managers"],
    },
    {
      label: "on-call",
      question: "Is on-call duty paid?",
      answer: "150 euro a week.",
      phrasings: [],
      audiences: ["engineering"],
    },
  ],
  questions: [],
};

let store: EvalStore;

beforeAll(async () => {
  store = await loadEvalStore(import.meta.url, tiny);
});

afterAll(async () => {
  await store?.drop();
});

const keys = async (asker: keyof EvalStore["caps"], question: string) =>
  (await keywordSearch(store.caps[asker], question)).map((result) => store.keyOf(result));

describe("the evaluation loader", () => {
  it("names a fresh per-run evaluation database", () => {
    expect(store.name).toMatch(/^test_eval_loader_eval_[0-9a-f]{8}$/);
  });

  it("loads policies and FAQs so each asker finds what they may read", async () => {
    expect(await keys("payroll", "kitchen cleaning")).toEqual(["faq:kitchen"]);
    expect(await keys("payroll", "bicycle racks")).toEqual(["policy:parking-rules#Bicycles"]);
    expect(await keys("payroll", "confirm probation")).toEqual([]);
    expect(await keys("manager", "confirm probation")).toEqual(["faq:probation"]);
    expect(await keys("manager", "on-call duty paid")).toEqual([]);
    expect(await keys("engineering", "on-call duty paid")).toEqual(["faq:on-call"]);
    expect(await keys("hr", "on-call duty paid")).toEqual(["faq:on-call"]);
  });

  it("says who may read each source, from the corpus audiences", () => {
    expect(store.mayRead("payroll", "faq:kitchen")).toBe(true);
    expect(store.mayRead("payroll", "faq:probation")).toBe(false);
    expect(store.mayRead("engineering", "policy:parking-rules#Bicycles")).toBe(true);
    expect(store.mayRead("hr", "unknown:faq:0")).toBe(false);
  });
});

describe("a database for an evaluation", () => {
  it("is refused unless it is a per-run evaluation database", async () => {
    const other = await createTestDatabase(import.meta.url, { tag: "other" });
    try {
      await expect(assertFreshEvalDatabase(other.name, await other.as("root"))).rejects.toThrow(
        /not a per-run evaluation database/,
      );
      await expect(
        assertFreshEvalDatabase("hr_operations", await other.as("root")),
      ).rejects.toThrow(/not a per-run evaluation database/);
    } finally {
      await other.drop();
    }
  });

  it("is refused once it holds content", async () => {
    const used = await createTestDatabase(import.meta.url, { tag: "eval" });
    try {
      const root = await used.as("root");
      await expect(assertFreshEvalDatabase(used.name, root)).resolves.toBeUndefined();
      await root
        .collection(collections.knowledgeChunks)
        .insertOne({ text: "left over" }, { bypassDocumentValidation: true });
      await expect(assertFreshEvalDatabase(used.name, root)).rejects.toThrow(/fresh database/);
    } finally {
      await used.drop();
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
