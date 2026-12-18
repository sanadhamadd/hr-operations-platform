/*
 * `npm run analytics:explain [-- --check]`: measures HR's analytics pipelines on a synthetic store
 * in a fresh database on the local MongoDB container, and writes the numbers to
 * tests/analytics/reports/explain.json. With --check it compares them with that file instead, and
 * fails on any difference. This file only starts the run; tests/analytics/analytics.explain.ts
 * does the work, through the data tests' support, as the evaluation does.
 */
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);

try {
  const unknown = args.filter((arg) => arg !== "--check");
  if (unknown.length > 0) throw new Error(`Unknown option ${unknown[0]}.`);
  const run = spawnSync(
    "npx",
    [
      "vitest",
      "run",
      "--config",
      "vitest.analytics.config.mts",
      "tests/analytics/analytics.explain.ts",
    ],
    {
      stdio: "inherit",
      env: { ...process.env, ANALYTICS_EXPLAIN_CHECK: args.includes("--check") ? "1" : "" },
    },
  );
  process.exitCode = run.status ?? 1;
} catch (error) {
  console.error(
    `The explain run did not start: ${error instanceof Error ? error.message : "unknown error"}`,
  );
  process.exitCode = 1;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
