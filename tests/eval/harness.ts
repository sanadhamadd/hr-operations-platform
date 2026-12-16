import { execFileSync } from "node:child_process";

import type { SearchResult } from "@/lib/data/access/retrieval";

import type { EvalStore } from "../data/eval-loader";
import { gateResults, type GateResult } from "./gates";
import { metricsFor, type Metrics, type Outcome } from "./metrics";
import { questionTypes, type Asker, type EvalSet, type QuestionType } from "./set";

/*
 * Runs every question of a set through a retriever, as its asker, and reports the metrics. A
 * report has no timestamp, so the same retriever over the same set at the same commit writes the
 * same file; a holdout report carries the metrics only, never a question or a result.
 */

export type Retriever = {
  name: string;
  /** The embedding model, or null for a retriever that uses none. */
  model: string | null;
  search(caps: EvalStore["caps"][Asker], question: string): Promise<SearchResult[]>;
};

/** The settings a report is pinned to. */
export type Thresholds = { high: number };

export type Report = {
  set: string;
  setVersion: string;
  retriever: string;
  model: string | null;
  thresholds: Thresholds;
  commit: string;
  counts: { questions: number; byType: Record<QuestionType, number> };
  metrics: Metrics;
  /** Each gate, its bar, and whether this run meets it. */
  gates: Record<string, GateResult>;
  byType: Record<QuestionType, Metrics>;
  /**
   * Dev runs only: each question whose top result is not its target (for a question expecting
   * nothing, any confident result), as one line: its id and
   * asker, its words, what it expects, and its top 3 results with their scores.
   */
  misses?: string[];
};

/** Asks every question of `set` in turn and records the ranked results, scores rounded. */
export async function askAll(
  set: EvalSet,
  store: EvalStore,
  retriever: Retriever,
): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  for (const question of set.questions) {
    const results = await retriever.search(store.caps[question.asker], question.text);
    outcomes.push({
      ...question,
      results: results.map((result) => ({
        key: store.keyOf(result),
        score: Math.round(result.score * 10_000) / 10_000,
      })),
    });
  }
  return outcomes;
}

export function reportFor(
  set: EvalSet,
  store: Pick<EvalStore, "mayRead">,
  retriever: Pick<Retriever, "name" | "model">,
  thresholds: Thresholds,
  outcomes: readonly Outcome[],
  { holdout = false, commit = currentCommit() }: { holdout?: boolean; commit?: string } = {},
): Report {
  const metrics = (subset: readonly Outcome[]) =>
    metricsFor(subset, thresholds.high, store.mayRead);
  const ofType = (type: QuestionType) => outcomes.filter((outcome) => outcome.type === type);
  const report: Report = {
    set: set.name,
    setVersion: set.version,
    retriever: retriever.name,
    model: retriever.model,
    thresholds,
    commit,
    counts: {
      questions: outcomes.length,
      byType: Object.fromEntries(questionTypes.map((t) => [t, ofType(t).length])) as Record<
        QuestionType,
        number
      >,
    },
    metrics: metrics(outcomes),
    gates: gateResults(metrics(outcomes)),
    byType: Object.fromEntries(questionTypes.map((t) => [t, metrics(ofType(t))])) as Record<
      QuestionType,
      Metrics
    >,
  };
  if (!holdout) {
    report.misses = outcomes
      .filter((outcome) => {
        const top = outcome.results[0];
        // A question expecting nothing is missed only when something is confidently returned.
        return outcome.expect === "none"
          ? top !== undefined && top.score >= thresholds.high
          : top?.key !== outcome.expect;
      })
      .map((outcome) => {
        const got = outcome.results.slice(0, 3).map((result) => `${result.key} ${result.score}`);
        return (
          `${outcome.id} ${outcome.asker}: "${outcome.text}" expects ${outcome.expect}; ` +
          `got ${got.length > 0 ? got.join(", ") : "nothing"}`
        );
      });
  }
  return report;
}

/** The commit the run measures: EVAL_COMMIT when set, else the checkout's HEAD. */
export function currentCommit(): string {
  if (process.env.EVAL_COMMIT) return process.env.EVAL_COMMIT;
  return execFileSync("git", ["rev-parse", "--short=10", "HEAD"], { encoding: "utf8" }).trim();
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
