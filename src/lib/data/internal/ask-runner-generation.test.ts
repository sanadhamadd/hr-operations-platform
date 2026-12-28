import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Answer } from "../access/answers";

/*
 * The ask runner and the answer generator, with the database and the model stubbed: the runner
 * imports the generation module when it loads, so a generation setting switched on with no
 * provider stops the ask path from loading; and each answer the runner builds is handed to the
 * disabled generator, whose output changes nothing shown or recorded.
 */

vi.mock("server-only", () => ({}));

const caps = { authUserId: randomUUID() };
const found = vi.hoisted(() => ({ value: null as unknown }));
const built = vi.hoisted(() => new Map<string, unknown>());

vi.mock("./policy", async (original) => ({
  ...(await original<typeof import("./policy")>()),
  assertCapabilities: () => {},
}));
vi.mock("../access/acting-user", () => ({ actingUserFor: () => ({ acting: true }) }));
vi.mock("../access/matching", () => ({ match: async () => found.value }));
vi.mock("../access/answers", () => ({
  buildAnswer: async (_caps: unknown, id: string) => built.get(id) ?? null,
  relatedPassages: async () => [],
}));

const policyId = "64b7f0c2a1b2c3d4e5f60720";
const versionId = "64b7f0c2a1b2c3d4e5f60721";
const answer = (id: string): Answer => ({
  faq: { id, version: 3, question: `Question ${id}?`, answer: "Use the form.", underReview: false },
  form: null,
  passages: [
    {
      policyId,
      slug: "leave",
      title: "Leave",
      versionId,
      sectionId: "0123456789abcdef",
      heading: "Booking",
      body: "Book two weeks ahead.",
    },
  ],
  citations: [
    { kind: "faq", id, version: 3 },
    { kind: "policy_section", policyId, versionId, sectionId: "0123456789abcdef" },
  ],
});
const a = "64b7f0c2a1b2c3d4e5f600aa";
const b = "64b7f0c2a1b2c3d4e5f600bb";

/** The generator's input for answer `id`, as the runner must build it. */
const generationInputOf = (id: string) => ({
  faq: { id, version: 3, question: `Question ${id}?`, answer: "Use the form." },
  passages: answer(id).passages,
  citations: [
    { kind: "faq", id, version: 3 },
    { kind: "policy_section", id: policyId, versionId, sectionId: "0123456789abcdef" },
  ],
});

/** A generator that tries to say and cite something else: the runner must ignore it. */
const generate = vi.fn(async () => ({
  text: "Invented: you get forty days.",
  citations: [{ kind: "faq" as const, id: "64b7f0c2a1b2c3d4e5f6dead", version: 9 }],
}));

function dependencies() {
  // Typed with its arguments, so a test can read back the user, the input and the options.
  const recordAsk = vi.fn<
    (...args: unknown[]) => Promise<{ questionId: string; groupId: null; meaning: null }>
  >(async () => ({
    questionId: "q-1",
    groupId: null,
    meaning: null,
  }));
  return {
    recordAsk,
    deps: {
      embedder: async () => ({
        model: "fake",
        dimensions: 2,
        embedPassages: async () => [],
        embedQuery: async () => [1, 0],
      }),
      settings: {} as never,
      questions: () => ({ asksToday: async () => 0, recordAsk }),
      dailyLimit: 30,
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  generate.mockClear();
  built.clear();
});

afterEach(() => {
  vi.doUnmock("@/lib/answers/generation");
});

describe("loading the ask path", () => {
  it("imports the generation module statically, when the module loads", () => {
    const source = readFileSync(
      join(process.cwd(), "src", "lib", "data", "internal", "ask-runner.ts"),
      "utf8",
    );
    expect(source).toMatch(
      /^import \{[^}]*answerGenerator[^}]*\} from "@\/lib\/answers\/generation";$/m,
    );
    expect(source).toMatch(/^const generator = answerGenerator\(\);$/m);
  });

  it("fails while generation is switched on with no provider, saying why", async () => {
    vi.doMock("@/lib/answers/generation", async (original) => {
      const actual = await original<typeof import("@/lib/answers/generation")>();
      // What the module's own load check does with { enabled: true }.
      actual.checkedGeneration({ enabled: true });
      return actual;
    });
    const failure: unknown = await import("./ask-runner").then(
      () => null,
      (error: unknown) => error,
    );
    // The test runner wraps an error thrown while a module loads; the reason is its cause.
    const cause = (failure as { cause?: unknown } | null)?.cause ?? failure;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toContain(
      "Answer generation is switched on, but no provider is configured",
    );
  });

  it("loads with generation switched off", async () => {
    await expect(import("./ask-runner")).resolves.toHaveProperty("runAsk");
  });
});

describe("each answer built", () => {
  beforeEach(() => {
    vi.doMock("@/lib/answers/generation", async (original) => ({
      ...(await original<typeof import("@/lib/answers/generation")>()),
      answerGenerator: () => ({ enabled: false, generate }),
    }));
  });

  it("goes to the generator once, and what it returns changes nothing shown or recorded", async () => {
    built.set(a, answer(a));
    found.value = { state: "answered", faqId: a, candidates: [], sections: [] };
    const { runAsk } = await import("./ask-runner");
    const { deps, recordAsk } = dependencies();
    const result = await runAsk(caps as never, "How do I book leave?", deps);
    expect(result).toEqual({ kind: "answered", questionId: "q-1", answer: answer(a) });
    expect(generate).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledWith(generationInputOf(a));
    expect(recordAsk.mock.calls[0]![1]).toEqual({
      text: "How do I book leave?",
      outcome: "answered",
      faqId: a,
      citations: answer(a).citations,
    });
    expect(JSON.stringify([result, recordAsk.mock.calls])).not.toMatch(/Invented|dead/);
  });

  it("goes to the generator once per offered answer that builds", async () => {
    built.set(a, answer(a));
    built.set(b, answer(b));
    found.value = {
      state: "possible",
      faqId: null,
      candidates: [{ faqId: a }, { faqId: b }, { faqId: "64b7f0c2a1b2c3d4e5f600cc" }],
      sections: [],
    };
    const { runAsk } = await import("./ask-runner");
    const { deps, recordAsk } = dependencies();
    const result = await runAsk(caps as never, "How do I book leave?", deps);
    expect(result).toEqual({
      kind: "possible",
      questionId: "q-1",
      answers: [answer(a), answer(b)],
    });
    expect(generate.mock.calls).toEqual([[generationInputOf(a)], [generationInputOf(b)]]);
    expect(recordAsk.mock.calls[0]![1]).toEqual({
      text: "How do I book leave?",
      outcome: "possible",
      candidateIds: [a, b],
    });
  });

  it("is never asked for a question no FAQ answers", async () => {
    found.value = { state: "not_answered", faqId: null, candidates: [], sections: [] };
    const { runAsk } = await import("./ask-runner");
    expect(await runAsk(caps as never, "Zebra quartz harmonica", dependencies().deps)).toEqual({
      kind: "out_of_scope",
    });
    expect(generate).not.toHaveBeenCalled();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
