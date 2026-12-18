/*
 * Whether answers are written by a language model. Off: an answer is only stored, published text,
 * the FAQ's answer and the policy passages it cites. There is no provider here, so the only
 * generator is one that generates nothing. The setting is checked when this module loads, so
 * importing it with generation switched on throws. The setting lives in this file alone: no
 * environment variable can switch it on. The gates generation must pass before it is switched on
 * are in docs/decisions/0003-answer-generation.md.
 */

/** A source an answer cites, by the version it was read at. */
export type Citation =
  | { kind: "faq"; id: string; version: number }
  | { kind: "policy_section"; id: string; versionId: string; sectionId: string };

/** The evidence a generated answer may draw on: the FAQ, its cited passages and their citations. */
export type GenerationInput = {
  faq: { id: string; version: number; question: string; answer: string };
  passages: readonly {
    policyId: string;
    slug: string;
    title: string;
    versionId: string;
    sectionId: string;
    heading: string;
    body: string;
  }[];
  citations: readonly Citation[];
};

/** A generated answer: its text, and the citations it used, each one of the input's. */
export type GeneratedAnswer = { text: string; citations: Citation[] };

export type AnswerGenerator = {
  /** False for the disabled generator, whose result is empty and is to be ignored. */
  readonly enabled: boolean;
  generate(input: GenerationInput): Promise<GeneratedAnswer>;
};

export type Generation = {
  /** Whether answers are generated. Only false is accepted while no provider exists. */
  readonly enabled: boolean;
};

/** Frozen: no module can switch it at run time; a change is an edit here, checked when loaded. */
export const generation: Generation = Object.freeze({ enabled: false });

/**
 * `value`, refused unless it is exactly `{ enabled: boolean }` and generation is off: with no
 * provider, an answer cannot be generated, and an ask must never seem to be answered by a model
 * that is not there.
 */
export function checkedGeneration(value: unknown): Generation {
  if (
    typeof value !== "object" ||
    value === null ||
    Object.keys(value).join() !== "enabled" ||
    typeof (value as Generation).enabled !== "boolean"
  ) {
    throw new Error("The generation setting is { enabled: boolean } and nothing else.");
  }
  if ((value as Generation).enabled) {
    throw new Error(
      "Answer generation is switched on, but no provider is configured: switch it off in src/lib/answers/generation.ts.",
    );
  }
  return value as Generation;
}

/** The generator while generation is off: it reads nothing and generates nothing. */
export const disabledGenerator: AnswerGenerator = Object.freeze({
  enabled: false,
  generate: async () => ({ text: "", citations: [] }),
});

/** The generator for `setting`, after checking it; the disabled one is the only one there is. */
export function answerGenerator(setting: unknown = generation): AnswerGenerator {
  checkedGeneration(setting);
  return disabledGenerator;
}

// Checked when the module loads: anything that imports this module with generation switched on
// and no provider fails to load.
checkedGeneration(generation);

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
