import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Capabilities } from "../internal/policy";
import { keywordSearch, searchResultLimit } from "./retrieval";

vi.mock("server-only", () => ({}));

const audiences = vi.fn<(caps: unknown) => string[] | null>();
vi.mock("./audiences", () => ({ readerAudiences: (caps: unknown) => audiences(caps) }));
vi.mock("../internal/policy", () => ({
  readAccessData: (work: () => Promise<unknown>) => work(),
}));

type Call = { collection: string; args: unknown[] };
const calls: Call[] = [];
let hits: object[] = [];
let rows: Record<string, object[]> = {};

vi.mock("../internal/client", () => ({
  getDatabase: () => ({
    collection: (collection: string) => ({
      aggregate: (...args: unknown[]) => {
        calls.push({ collection, args });
        return { toArray: async () => hits };
      },
      find: (...args: unknown[]) => {
        calls.push({ collection, args });
        return { toArray: async () => rows[collection] ?? [] };
      },
    }),
  }),
}));

const id = (n: number) => ({ toString: () => n.toString(16).padStart(24, "0") });
const caps = {} as Capabilities;
const searchStage = () =>
  (calls[0]!.args[0] as Record<string, unknown>[])[0]!.$search as {
    compound: { must: unknown[]; filter: { in: { path: string; value: string[] } }[] };
  };

beforeEach(() => {
  calls.length = 0;
  hits = [];
  rows = {};
  audiences.mockReturnValue(["all", "d1"]);
});

describe("keyword search", () => {
  it("asks for the viewer's audiences before anything else, so a forged object is refused", async () => {
    audiences.mockImplementation(() => {
      throw new TypeError("Resolved capabilities are required.");
    });
    await expect(keywordSearch(caps, "no")).rejects.toThrow(TypeError);
    expect(calls).toEqual([]);
  });

  it.each([["ab"], [" a  "], ["x".repeat(301)], [42], [null]])(
    "searches nothing for %j",
    async (question) => {
      await expect(keywordSearch(caps, question)).resolves.toEqual([]);
      expect(calls).toEqual([]);
    },
  );

  it("filters by the viewer's audiences inside the search, under the read time limit", async () => {
    await keywordSearch(caps, "  annual   leave ");
    const search = searchStage();
    expect(search.compound.must).toEqual([{ text: { query: "annual leave", path: "text" } }]);
    expect(search.compound.filter).toContainEqual({
      in: { path: "audiences", value: ["all", "d1"] },
    });
    expect(calls[0]!.args[1]).toEqual({ maxTimeMS: 2_000 });
  });

  it("has no audience filter for HR, who read every audience", async () => {
    audiences.mockReturnValue(null);
    await keywordSearch(caps, "annual leave");
    expect(searchStage().compound.filter.map((f) => f.in.path)).toEqual(["kind"]);
  });

  it("never reads a chunk's text out of the search", async () => {
    await keywordSearch(caps, "annual leave");
    const project = (calls[0]!.args[0] as Record<string, unknown>[]).find(
      (stage) => stage.$project,
    );
    expect(project).toEqual({
      $project: { _id: 0, kind: 1, sourceId: 1, key: 1, score: { $meta: "searchScore" } },
    });
  });

  it("answers a phrasing match with the FAQ's own question and answer, read again for the viewer", async () => {
    hits = [
      { kind: "faq_phrasing", sourceId: id(1), key: "c".repeat(16), score: 3 },
      { kind: "faq_answer", sourceId: id(1), key: "answer", score: 2 },
    ];
    rows = { faqs: [{ _id: id(1), question: "How much leave?", answer: "Twenty-five days." }] };

    const results = await keywordSearch(caps, "days off");

    expect(results).toEqual([
      {
        kind: "faq",
        id: id(1).toString(),
        question: "How much leave?",
        answer: "Twenty-five days.",
        status: "active",
        score: 3,
      },
    ]);
    const faqRead = calls.find((call) => call.collection === "faqs")!;
    expect(faqRead.args[0]).toMatchObject({
      status: { $in: ["active", "needs_review"] },
      audiences: { $in: ["all", "d1"] },
    });
    expect(faqRead.args[1]).toEqual({
      projection: { question: 1, answer: 1, status: 1 },
      maxTimeMS: 2_000,
    });
  });

  it("drops an FAQ the second read no longer finds", async () => {
    hits = [{ kind: "faq_answer", sourceId: id(1), key: "answer", score: 2 }];
    await expect(keywordSearch(caps, "days off")).resolves.toEqual([]);
  });

  it("answers a section from the version the policy publishes now, and drops a removed one", async () => {
    hits = [
      { kind: "policy_section", sourceId: id(7), key: "aaaaaaaaaaaaaaaa", score: 4 },
      { kind: "policy_section", sourceId: id(7), key: "bbbbbbbbbbbbbbbb", score: 1 },
    ];
    rows = {
      policies: [{ _id: id(7), slug: "leave", title: "Leave", published: { versionId: id(8) } }],
      policyVersions: [
        {
          _id: id(8),
          policyId: id(7),
          sections: [
            { sectionId: "aaaaaaaaaaaaaaaa", heading: "Booking", body: "Two weeks ahead." },
          ],
        },
      ],
    };

    await expect(keywordSearch(caps, "booking leave")).resolves.toEqual([
      {
        kind: "policy_section",
        id: id(7).toString(),
        slug: "leave",
        title: "Leave",
        sectionId: "aaaaaaaaaaaaaaaa",
        heading: "Booking",
        body: "Two weeks ahead.",
        score: 4,
      },
    ]);
  });

  it("returns at most five results, one per source, best first", async () => {
    hits = Array.from({ length: 8 }, (_, n) => ({
      kind: "faq_answer",
      sourceId: id(n),
      key: "answer",
      score: n,
    }));
    rows = {
      faqs: Array.from({ length: 8 }, (_, n) => ({ _id: id(n), question: `Q${n}?`, answer: "A." })),
    };
    const results = await keywordSearch(caps, "question");
    expect(results.map((result) => result.score)).toEqual([7, 6, 5, 4, 3]);
    expect(results).toHaveLength(searchResultLimit);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
