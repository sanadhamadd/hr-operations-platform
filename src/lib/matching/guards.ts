/*
 * The guards on a confident FAQ match. Each can only lower a match to a possible one, which the
 * asker confirms, never raise one: lowerOnly is the one place a band changes. Their settings were
 * chosen on the dev evaluation set only and are frozen before the holdout set is run: the
 * evaluation records a hash of them and a holdout run refuses settings that differ.
 */

export type Band = "high" | "possible" | "low";

const rank: Record<Band, number> = { low: 0, possible: 1, high: 2 };

/** The lower of `band` and `cap`: a guard's cap can lower a band and never raise it. */
export function lowerOnly(band: Band, cap: Band): Band {
  return rank[cap] < rank[band] ? cap : band;
}

export const guardNames = ["margin", "section_first", "contrast", "needs_review"] as const;

/** Raised whenever what a guard checks changes, so frozen settings no longer match. */
export const guardLogicVersion = 1;
export type GuardName = (typeof guardNames)[number];

export type Guards = {
  /** How far the top FAQ must lead the result ranked next below it, of any kind. */
  margin: number;
  /** Patterns, on the normalised question, of a question that contrasts two things. */
  contrast: readonly string[];
};

export const guards: Guards = {
  margin: 0.04,
  contrast: [
    // "sick days, not holidays"
    ",\\s*not\\b",
    // "not the mother but the father"
    "\\bnot\\b.*\\bbut\\b",
    "\\brather than\\b",
    "\\binstead of\\b",
    "\\bother than\\b",
    "\\bisn't\\b",
    "\\baren't\\b",
    // "not just maternity, only shared leave"
    "\\bnot\\b.*\\bonly\\b",
  ],
};

/** A ranked search result, as the guards read it. */
export type Ranked = {
  kind: "faq" | "policy_section";
  id: string;
  score: number;
  status?: "active" | "needs_review";
};

/** The question as the contrast patterns read it: lower case, plain apostrophes, single spaces. */
export function normalised(question: string): string {
  return question
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** Whether `question` contrasts two things, so the nearest FAQ may be the one it rules out. */
export function contrasts(
  question: string,
  patterns: readonly string[] = guards.contrast,
): boolean {
  const text = normalised(question);
  return patterns.some((pattern) => new RegExp(pattern).test(text));
}

/**
 * The guards that would lower a confident match of `results`' top FAQ for `question`. Results are
 * best first and may hold policy sections, which never answer but count against the margin.
 */
export function loweringGuards(
  question: string,
  results: readonly Ranked[],
  settings: Guards = guards,
): GuardName[] {
  const at = results.findIndex((result) => result.kind === "faq");
  if (at < 0) return [];
  const top = results[at]!;
  // Against results ranked below it only: a policy section above it is section_first's case.
  const next = results[at + 1]?.score ?? 0;
  const lowered: GuardName[] = [];
  if (top.score - next < settings.margin - 1e-9) lowered.push("margin");
  if (at > 0) lowered.push("section_first");
  if (contrasts(question, settings.contrast)) lowered.push("contrast");
  if (top.status === "needs_review") lowered.push("needs_review");
  return lowered;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
