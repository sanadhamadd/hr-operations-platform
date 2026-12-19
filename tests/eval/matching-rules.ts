import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

import { bandRules, type Bands } from "@/lib/matching/bands";
import { guardLogicVersion, type GuardName, type Guards } from "@/lib/matching/guards";

import type { Asker, Expected, QuestionType } from "./set";

/*
 * The matching evaluation's measures and the rules that set its bands, on the dev set only. A
 * holdout run checks the settings' hash against the committed dev report first, so the settings
 * the holdout measures are exactly the ones chosen on dev.
 */

export type MatchOutcome = {
  id: string;
  type: QuestionType;
  asker: Asker;
  text: string;
  expect: Expected;
  state: "answered" | "possible" | "not_answered";
  /** The top FAQ's corpus key and score, or null when no FAQ reached the possible band. */
  key: string | null;
  score: number | null;
  candidates: string[];
  /** Each candidate's score, in the same order. */
  candidateScores: number[];
  loweredBy: GuardName[];
};

export type MatchingMetrics = {
  questions: number;
  answered: number;
  /** Of the answered questions, the share answered with their target. */
  answeredPrecision: number | null;
  /**
   * Questions answered with an FAQ that is not their target, over all questions; a question with
   * no answer in the corpus that is answered at all counts.
   */
  wrongFaqRate: number;
  possible: number;
  /** Of the possible matches whose target is an FAQ, the share that offer it. */
  possibleRecall: number | null;
  notAnswered: number;
  /** Questions with no answer in the corpus that were not answered. */
  noneHeld: number | null;
  /** Questions with no answer in the corpus that were offered any FAQ, answered or possible. */
  falseOfferRate: number | null;
  /** Offered FAQs the asker may not read. Must be 0. */
  audienceLeaks: number;
  /** Dev negation pairs ("X, not Y") that were answered. Must be 0. */
  negationPairsAnswered: number;
};

export const matchingGates = {
  answeredPrecision: { atLeast: 0.95 },
  wrongFaqRate: { atMost: 0.02 },
  recallAt5: { atLeast: 0.9 },
  audienceLeaks: { atMost: 0 },
} as const;

const ratio = (part: number, whole: number) =>
  whole === 0 ? null : Math.round((part / whole) * 10_000) / 10_000;

/** Whether `outcome` is one of the set's negation pairs: a hard negative saying "not". */
export const isNegationPair = (outcome: Pick<MatchOutcome, "type" | "text">) =>
  outcome.type === "hard_negative" && /\bnot\b/i.test(outcome.text);

export function matchingMetrics(
  outcomes: readonly MatchOutcome[],
  mayRead: (asker: Asker, key: string) => boolean,
): MatchingMetrics {
  const answered = outcomes.filter((outcome) => outcome.state === "answered");
  const possible = outcomes.filter((outcome) => outcome.state === "possible");
  const possibleFaq = possible.filter((outcome) => outcome.expect.startsWith("faq:"));
  const none = outcomes.filter((outcome) => outcome.expect === "none");
  return {
    questions: outcomes.length,
    answered: answered.length,
    answeredPrecision: ratio(
      answered.filter((outcome) => outcome.key === outcome.expect).length,
      answered.length,
    ),
    wrongFaqRate:
      ratio(answered.filter((outcome) => outcome.key !== outcome.expect).length, outcomes.length) ??
      0,
    possible: possible.length,
    possibleRecall: ratio(
      possibleFaq.filter((outcome) => outcome.candidates.includes(outcome.expect)).length,
      possibleFaq.length,
    ),
    notAnswered: outcomes.filter((outcome) => outcome.state === "not_answered").length,
    noneHeld: ratio(none.filter((outcome) => outcome.state !== "answered").length, none.length),
    falseOfferRate: ratio(
      none.filter((outcome) => outcome.state !== "not_answered").length,
      none.length,
    ),
    audienceLeaks: outcomes
      .flatMap((outcome) =>
        [...new Set([outcome.key, ...outcome.candidates])].filter(
          (key): key is string => key !== null && !mayRead(outcome.asker, key),
        ),
      )
      .filter(Boolean).length,
    negationPairsAnswered: answered.filter(isNegationPair).length,
  };
}

/** Scores kept to four places, rounded down, so a recorded bar never sits above its score. */
const floor4 = (score: number) => Math.floor(score * 10_000) / 10_000;

/**
 * The possible band's rule, on outcomes matched with the high band empty and the possible band
 * open, so each question's best three FAQs are its candidates: the lowest score at which at least
 * `bandRules.possibleRecall` of the questions whose target is an FAQ still have it offered. A possible match is a
 * suggestion the asker confirms, so missing an answerable question costs more than offering one
 * that has no answer.
 */
export function possibleFor(outcomes: readonly MatchOutcome[]): number {
  const answerable = outcomes.filter((outcome) => outcome.expect.startsWith("faq:"));
  const offered = answerable
    .map((outcome) => outcome.candidateScores[outcome.candidates.indexOf(outcome.expect)])
    .filter((score): score is number => score !== undefined)
    .sort((a, b) => b - a);
  const needed = Math.ceil(answerable.length * bandRules.possibleRecall);
  return needed === 0 || offered.length < needed ? 0 : floor4(offered[needed - 1]!);
}

/**
 * The high band's rule, on outcomes matched with every guard on and every top FAQ above the bar:
 * the lowest top-FAQ score strictly above `possible`, so the two never tie, at which answered wrong
 * FAQs stay within `bandRules.wrongFaqAllowance` of the questions; null when none does.
 */
export function highFor(outcomes: readonly MatchOutcome[], possible: number): number | null {
  const unguarded = outcomes.filter(
    (outcome) => outcome.score !== null && outcome.loweredBy.length === 0,
  );
  const bars = [...new Set(unguarded.map((outcome) => floor4(outcome.score!)))]
    .filter((bar) => bar > possible)
    .sort((a, b) => a - b);
  const high = bars.find(
    (bar) =>
      unguarded.filter((outcome) => outcome.score! >= bar && outcome.key !== outcome.expect)
        .length /
        outcomes.length <=
      bandRules.wrongFaqAllowance,
  );
  return high ?? null;
}

/**
 * The hash a holdout run must match: every band and guard setting in a fixed order, and the text
 * of the files whose logic decides a match, so changing how a guard decides changes it too.
 */
export function settingsHash(
  bands: Bands,
  guards: Guards,
  candidateLimit: number,
  logic: readonly string[],
): string {
  const settings = [
    logic.map((text) => createHash("sha256").update(text).digest("hex")),
    guardLogicVersion,
    candidateLimit,
    bands.model,
    bands.high,
    bands.possible,
    bandRules.possibleRecall,
    bandRules.wrongFaqAllowance,
    guards.margin,
    [...guards.contrast],
  ];
  return createHash("sha256").update(JSON.stringify(settings)).digest("hex");
}

/**
 * `path` with every symbolic link in it resolved, through its nearest existing folder when the
 * file or its folders are not there yet, in lower case: the checkout lives on a case-insensitive
 * file system, where "/Work/Repo" and "/work/repo" are the same folder.
 */
function comparable(path: string): string {
  let existing = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(existing), ...rest).toLowerCase();
    } catch {
      const parent = dirname(existing);
      if (parent === existing) return resolve(path).toLowerCase();
      rest.unshift(basename(existing));
      existing = parent;
    }
  }
}

/**
 * Why `path` cannot be written safely, or null: the file itself must not be a link, and no folder
 * on the way to it may be a link that leads nowhere. A link that does not resolve cannot be
 * compared, and writing through it could create its target anywhere, the repository included.
 */
export function linkRefusal(path: string): string | null {
  const full = resolve(path);
  const parts = full.split(sep).filter(Boolean);
  let prefix = full.startsWith(sep) ? sep : "";
  for (const [index, part] of parts.entries()) {
    prefix = join(prefix, part);
    let link: boolean;
    try {
      link = lstatSync(prefix).isSymbolicLink();
    } catch {
      return null; // Nothing here yet, so nothing below it either.
    }
    if (!link) continue;
    if (index === parts.length - 1) return "the file named is a symbolic link";
    try {
      realpathSync(prefix);
    } catch {
      return "a folder on the way is a symbolic link that leads nowhere";
    }
  }
  return null;
}

/** Whether `path` is the repository or anything inside it, links and letter case aside. */
export function insideRepository(path: string, repository: string): boolean {
  const target = comparable(path);
  const root = comparable(repository);
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Where a run writes its result. Only the dev set writes a report into the repository, and only
 * to its committed report: a file named with EVAL_OUT is always outside it, so a run can never
 * replace a committed report or leave its result where it could be committed. A run on any
 * other set, such as the holdout, must name one, so its one official result is on record.
 */
export function resultPath({
  dev,
  requested,
  devReport,
  repository,
}: {
  dev: boolean;
  /** EVAL_OUT, if set. */
  requested: string | undefined;
  devReport: string;
  repository: string;
}): string {
  if (!requested) {
    if (dev) return devReport;
    throw new Error("A run on a set other than dev needs EVAL_OUT, a file outside the repository.");
  }
  const refused = linkRefusal(requested);
  if (refused) throw new Error(`EVAL_OUT is refused: ${refused}.`);
  if (insideRepository(requested, repository)) {
    throw new Error(
      dev
        ? "EVAL_OUT must name a file outside the repository; a dev run writes its committed report without it."
        : "A run on a set other than dev must write its result outside the repository.",
    );
  }
  return resolve(requested);
}

/**
 * Refuses a run on a set other than dev unless the checkout is clean and the settings hash committed at HEAD in
 * the dev report equals `hash`: the holdout measures exactly what was chosen and committed on dev.
 */
export function assertFrozen({
  hash,
  committedReport,
  dirty,
}: {
  hash: string;
  /** The dev report as committed at HEAD, or null when there is none. */
  committedReport: string | null;
  dirty: boolean;
}): void {
  if (dirty) throw new Error("A holdout run needs a checkout with no uncommitted changes.");
  const frozen =
    committedReport === null
      ? undefined
      : (JSON.parse(committedReport) as { settingsHash?: string }).settingsHash;
  if (frozen !== hash) {
    throw new Error("The band and guard settings differ from the committed dev report's.");
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
