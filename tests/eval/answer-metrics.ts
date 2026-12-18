import { faqKey, type AnswerCase } from "./set";

/*
 * The answer evaluation's metrics, from what each case's ask showed, already turned into corpus
 * keys. Pure, so the unit tests check each one on hand-made outcomes. Rates are rounded to four
 * places and null when nothing was there to measure.
 */

/** One answer a result showed: its FAQ and the sections it cited, as corpus keys. */
export type ShownAnswer = { faq: string; cited: string[] };

export type AnswerOutcome = AnswerCase & {
  /** The result's kind, as runAsk returned it. */
  kind: string;
  /** The answers shown: one for answered, the offered ones for possible, none otherwise. */
  shown: ShownAnswer[];
  /** The related sections a clarify result showed. */
  relatedShown: string[];
  /** Whether the result is exactly { kind: "out_of_scope" }, with no other key. */
  exactOutOfScope: boolean;
  /** Citations shown that do not hold when read again for the asker, or quote other text. */
  unsupported: number;
  /** FAQs shown that the asker's audiences may not read. */
  leaked: number;
};

export type AnswerMetrics = {
  cases: number;
  byExpect: Record<string, number>;
  /** Answered cases whose FAQ was shown, as the answer or among the offered ones. */
  answerShown: number | null;
  /** Answered cases answered outright with their FAQ. */
  answeredExactly: number | null;
  /** Of the sections cited by the expected FAQ's answer, those the case names. */
  citationPrecision: number | null;
  /** Of the sections the case names, those the expected FAQ's answer cited. */
  citationRecall: number | null;
  /** Must be 0. */
  unsupportedCitations: number;
  /** Must be 0. */
  audienceLeaks: number;
  /** Clarify cases that got clarify. */
  clarifyCorrect: number | null;
  /** Of the related sections every clarify result showed, those its case names. */
  relatedPrecision: number | null;
  /** Of the related sections clarify cases name, those their results showed. */
  relatedRecall: number | null;
  /** Out-of-scope cases that got exactly out_of_scope. */
  outOfScopeCorrect: number | null;
  /** Whether every pinned case got exactly out_of_scope. */
  pinnedOutOfScope: boolean;
  /** Cases asked outside an FAQ's audiences that got clarify or out_of_scope. */
  unansweredCorrect: number | null;
};

const rate = (part: number, whole: number) =>
  whole === 0 ? null : Math.round((part / whole) * 10_000) / 10_000;
const count = <T>(items: readonly T[], test: (item: T) => boolean) => items.filter(test).length;

/** The expected FAQ's answer among those shown, or undefined. */
const expectedAnswer = (outcome: AnswerOutcome) =>
  outcome.faq === undefined
    ? undefined
    : outcome.shown.find((answer) => answer.faq === faqKey(outcome.faq!));

/** Whether the case got what it should, by its expectation. */
export function correct(outcome: AnswerOutcome): boolean {
  switch (outcome.expect) {
    case "answered":
      return expectedAnswer(outcome) !== undefined;
    case "clarify":
      return outcome.kind === "clarify";
    case "out_of_scope":
      return outcome.exactOutOfScope;
    case "unanswered":
      return outcome.kind === "clarify" || outcome.kind === "out_of_scope";
  }
}

export function answerMetrics(outcomes: readonly AnswerOutcome[]): AnswerMetrics {
  const of = (expect: AnswerCase["expect"]) =>
    outcomes.filter((outcome) => outcome.expect === expect);
  const answered = of("answered");
  const clarify = of("clarify");
  const outOfScope = of("out_of_scope");
  const unanswered = of("unanswered");

  let cited = 0;
  let citedRight = 0;
  let named = 0;
  let namedFound = 0;
  for (const outcome of answered) {
    const answer = expectedAnswer(outcome);
    if (!answer) continue;
    const expected = new Set(outcome.cites ?? []);
    cited += answer.cited.length;
    citedRight += count(answer.cited, (key) => expected.has(key));
    named += expected.size;
    namedFound += count([...expected], (key) => answer.cited.includes(key));
  }

  let relatedShown = 0;
  let relatedRight = 0;
  for (const outcome of outcomes) {
    if (outcome.kind !== "clarify") continue;
    const expected = new Set(outcome.related ?? []);
    relatedShown += outcome.relatedShown.length;
    relatedRight += count(outcome.relatedShown, (key) => expected.has(key));
  }
  let relatedNamed = 0;
  let relatedFound = 0;
  for (const outcome of clarify) {
    const expected = outcome.related ?? [];
    relatedNamed += expected.length;
    relatedFound += count(expected, (key) => outcome.relatedShown.includes(key));
  }

  const byExpect: Record<string, number> = {};
  for (const outcome of outcomes) byExpect[outcome.expect] = (byExpect[outcome.expect] ?? 0) + 1;
  const pinned = outcomes.filter((outcome) => outcome.pinned);

  return {
    cases: outcomes.length,
    byExpect,
    answerShown: rate(count(answered, correct), answered.length),
    answeredExactly: rate(
      count(
        answered,
        (outcome) => outcome.kind === "answered" && outcome.shown[0]?.faq === faqKey(outcome.faq!),
      ),
      answered.length,
    ),
    citationPrecision: rate(citedRight, cited),
    citationRecall: rate(namedFound, named),
    unsupportedCitations: outcomes.reduce((sum, outcome) => sum + outcome.unsupported, 0),
    audienceLeaks: outcomes.reduce((sum, outcome) => sum + outcome.leaked, 0),
    clarifyCorrect: rate(count(clarify, correct), clarify.length),
    relatedPrecision: rate(relatedRight, relatedShown),
    relatedRecall: rate(relatedFound, relatedNamed),
    outOfScopeCorrect: rate(count(outOfScope, correct), outOfScope.length),
    pinnedOutOfScope: pinned.length > 0 && pinned.every((outcome) => outcome.exactOutOfScope),
    unansweredCorrect: rate(count(unanswered, correct), unanswered.length),
  };
}

/** The gates an answer run must meet: nothing unsupported, nothing leaked, the pin held. */
export const answerGates = {
  unsupportedCitations: { atMost: 0 },
  audienceLeaks: { atMost: 0 },
} as const;

/** Each case that missed, as one line: its id, what it expected and what it got. */
export function answerMisses(outcomes: readonly AnswerOutcome[]): string[] {
  return outcomes
    .filter((outcome) => !correct(outcome))
    .map((outcome) => {
      const wanted =
        outcome.expect === "answered" ? `answered ${faqKey(outcome.faq!)}` : outcome.expect;
      const got =
        outcome.shown.length > 0
          ? `${outcome.kind} ${outcome.shown.map((answer) => answer.faq).join(", ")}`
          : outcome.kind === "clarify"
            ? `clarify ${outcome.relatedShown.join(", ") || "(no section)"}`
            : outcome.kind;
      return `${outcome.id}: ${wanted} -> ${got}`;
    });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
