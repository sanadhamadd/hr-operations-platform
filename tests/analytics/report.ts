import { createHash } from "node:crypto";

import * as prettier from "prettier";

/*
 * The committed explain report: what each analytics pipeline did on the synthetic store, as plan
 * names and counts only. Timings vary between runs, so they are printed, never kept: the file is
 * exactly reproducible from its seed.
 */

export type PipelineReport = {
  /** A hash of the pipeline as written (dates and ids left out), so a changed pipeline is noticed. */
  shape: string;
  /** The winning plan's stages, from the top down to the index scan. */
  stages: string[];
  index: string;
  keysExamined: number;
  docsExamined: number;
  nReturned: number;
  /** The rows the pipeline returned. */
  groups: number;
  /** The records the read is bounded by: the window's questions, or its yes and no answers. */
  bound: number;
  /** For the helpfulness reads, the FAQ ids asked about. */
  faqIds?: number;
};

export type ExplainReport = {
  seed: number;
  records: number;
  weeks: number;
  mongodb: string;
  window: { from: string; to: string };
  pipelines: { outcomes: PipelineReport; helpful: PipelineReport; helpfulAtCap: PipelineReport };
};

export const reportPath = "tests/analytics/reports/explain.json";

/** The pipeline with its dates and FAQ ids replaced, hashed: equal for equal pipelines. */
export function pipelineShape(pipeline: unknown): string {
  const plain = (value: unknown): unknown => {
    if (value instanceof Date) return "<date>";
    if (Array.isArray(value)) {
      // A list of FAQ ids is the same pipeline however many it names, none included.
      const ids = value.every((item) => item?.constructor?.name === "ObjectId");
      return ids ? "<ids>" : value.map(plain);
    }
    if (value !== null && typeof value === "object") {
      if (value.constructor?.name === "ObjectId") return "<id>";
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
    }
    return value;
  };
  return createHash("sha256")
    .update(JSON.stringify(plain(pipeline)))
    .digest("hex")
    .slice(0, 16);
}

type Plain = Record<string, unknown>;

/** Every object in `value` (itself included) that has `key`, outermost first. */
function holding(value: unknown, key: string): Plain[] {
  if (Array.isArray(value)) return value.flatMap((item) => holding(item, key));
  if (value === null || typeof value !== "object") return [];
  const own = key in (value as Plain) ? [value as Plain] : [];
  return own.concat(Object.values(value as Plain).flatMap((item) => holding(item, key)));
}

/** The stage names from a plan node down its first input. */
function stagesOf(node: unknown): string[] {
  const stages: string[] = [];
  let at = node as Plain | undefined;
  while (at && typeof at === "object") {
    if (typeof at.stage === "string") stages.push(at.stage);
    at = (at.inputStage ?? (at.inputStages as unknown[] | undefined)?.[0]) as Plain | undefined;
  }
  return stages;
}

/** The plan names and counts of an aggregate explain("executionStats"), whatever engine ran it. */
export function planOf(explain: unknown): Omit<PipelineReport, "shape" | "groups" | "bound"> {
  const planner = holding(explain, "winningPlan")[0];
  const winning = planner?.winningPlan as Plain | undefined;
  const root = (winning?.queryPlan ?? winning) as Plain | undefined;
  const stats = holding(explain, "totalDocsExamined")[0];
  const index = holding(root, "indexName")[0]?.indexName;
  if (!root || !stats || typeof index !== "string") {
    throw new Error("The explain output has no winning plan, index or execution counts.");
  }
  return {
    stages: stagesOf(root),
    index,
    keysExamined: Number(stats.totalKeysExamined),
    docsExamined: Number(stats.totalDocsExamined),
    nReturned: Number(stats.nReturned),
  };
}

/** The longest time the explain reports anywhere, in milliseconds: printed, never kept. */
export function timingOf(explain: unknown): number | null {
  const times = holding(explain, "executionTimeMillis").map((node) =>
    Number(node.executionTimeMillis),
  );
  return times.length > 0 ? Math.max(...times) : null;
}

/**
 * The report as committed: formatted by the repository's own Prettier settings, so formatting the
 * file again changes nothing and the run's text can be compared with it byte for byte.
 */
export async function reportText(report: ExplainReport): Promise<string> {
  const options = (await prettier.resolveConfig(reportPath)) ?? {};
  return prettier.format(JSON.stringify(report), { ...options, filepath: reportPath });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
