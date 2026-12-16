import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { format, resolveConfig } from "prettier";

import type { GuardRow } from "./guards";
import type { Report } from "./harness";

/*
 * The comparison of the retrievers on the dev set, written from their committed reports to
 * tests/eval/reports/comparison.md (`npm run eval -- --compare`). The choice follows one rule on
 * these numbers alone: hybrid is adopted only if its recall@5 beats both others without a lower
 * high-band precision; otherwise the higher recall@5 wins, then the higher precision.
 */

export const retrievers = ["keyword", "vector", "hybrid"] as const;
export type Name = (typeof retrievers)[number];
export type Guards = {
  retriever: string;
  threshold: number;
  commit: string;
  rows: GuardRow[];
};

const reportsDirectory = join(process.cwd(), "tests", "eval", "reports");
export const comparisonFile = join(reportsDirectory, "comparison.md");

/** The committed dev reports and guard measurements. */
export function readReports(directory: string = reportsDirectory): {
  reports: Record<Name, Report>;
  guards: Guards;
} {
  const read = (file: string) => JSON.parse(readFileSync(join(directory, file), "utf8"));
  return {
    reports: Object.fromEntries(retrievers.map((name) => [name, read(`${name}.json`)])) as Record<
      Name,
      Report
    >,
    guards: read("guards.json"),
  };
}

/** The retriever the rule picks. A precision of null, nothing answered, counts as 0. */
export function chosen(reports: Record<Name, Report>): Name {
  const recall = (name: Name) => reports[name].metrics.recallAt5 ?? 0;
  const precision = (name: Name) => reports[name].metrics.highBandPrecision ?? 0;
  if (
    (["keyword", "vector"] as const).every(
      (other) => recall("hybrid") > recall(other) && precision("hybrid") >= precision(other),
    )
  ) {
    return "hybrid";
  }
  return recall("vector") > recall("keyword") ||
    (recall("vector") === recall("keyword") && precision("vector") >= precision("keyword"))
    ? "vector"
    : "keyword";
}

const percent = (value: number | null) =>
  value === null ? "none answered" : `${(value * 100).toFixed(2)}%`;

/** The comparison as Markdown, formatted as the repository formats it. */
export async function renderComparison({
  reports,
  guards,
}: {
  reports: Record<Name, Report>;
  guards: Guards;
}): Promise<string> {
  const winner = chosen(reports);
  const set = reports.keyword;
  const lines = [
    "# Retriever comparison (dev set)",
    "",
    `Written by \`npm run eval -- --compare\` from the reports beside it; do not edit by hand. Set ` +
      `\`${set.set}\` version \`${set.setVersion}\`, ${set.counts.questions} questions. Each ` +
      "threshold is the lowest top score at which confidently wrong FAQs stay within 1% of the " +
      "questions.",
    "",
    "| Retriever | Threshold | Recall@5 | High-band precision | High band | Wrong FAQ | Duplicates | Commit |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...retrievers.map((name) => {
      const { metrics, thresholds, commit } = reports[name];
      return (
        `| ${name} | ${thresholds.high} | ${percent(metrics.recallAt5)} | ` +
        `${percent(metrics.highBandPrecision)} | ${metrics.highBand} | ` +
        `${percent(metrics.wrongFaqRate)} | ${percent(metrics.duplicateRate)} | ${commit} |`
      );
    }),
    "",
    `**Chosen: ${winner}.** Hybrid is adopted only if its recall@5 beats both others without a ` +
      "lower high-band precision; otherwise the higher recall@5 wins, then the higher precision.",
    "",
    "## Appendix: guards on the vector retriever's confident answers",
    "",
    `Measured on the dev set at threshold ${guards.threshold}, commit ${guards.commit}, to show ` +
      "what each would do. No value is chosen here: a guard is set where answers are shown, on dev " +
      "data, and confirmed once on the holdout.",
    "",
    "| Guard | Questions answered | Precision of those answers |",
    "| --- | --- | --- |",
    ...guards.rows.map(
      (row) => `| ${row.guard} | ${percent(row.answered)} | ${percent(row.precision)} |`,
    ),
    "",
    "<!-- Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE. -->",
    "",
  ];
  const options = (await resolveConfig(comparisonFile)) ?? {};
  return format(lines.join("\n"), { ...options, parser: "markdown" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(comparisonFile, await renderComparison(readReports()));
  console.log(`Wrote ${comparisonFile}`);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
