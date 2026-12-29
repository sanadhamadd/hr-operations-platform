// Runs the concurrency tests three times in a row, stopping at the first failure. These are the
// tests for double submits (F1), deciders racing (F6), a decision racing a withdraw or a close
// (F7), people changes racing a decision (F9, F10), the daily limits under concurrency (F17) and a
// skip racing a new manager (F21b). Each is tagged with its row in its name, which is what selects
// it; each counts a transaction retry as normal and runs at least 20 rounds.
//
// A name pattern that matches nothing still exits 0, so a renamed or dropped tag would quietly take
// a race out of the check. Each run therefore reads the results and fails unless every row passed
// exactly its expected number of tests, counted by its exact tag with the brackets: "(F1)" is never
// "(F10)". The report is deleted before each run, so a run that wrote none can't pass on the last.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runs = 3;
const files = [
  "tests/data/requests-submit.test.ts",
  "tests/data/requests-decide.test.ts",
  "tests/data/requests-decider-races.test.ts",
  "tests/data/requests-closing.test.ts",
  "tests/data/requests-drafts.test.ts",
];
/**
 * How many tests each row has, exactly. A test that loses its tag, or is skipped, fails the run, as
 * does a new one until it is counted here.
 */
const expected = { F1: 1, F6: 7, F7: 2, F9: 1, F10: 6, F17: 4, F21b: 2 };
const rows = Object.keys(expected);
const pattern = `\\((${rows.join("|")})\\)`;

/** The names of the tests that passed, from vitest's JSON report. */
function passedNames(reportFile) {
  if (!existsSync(reportFile)) throw new Error("The run wrote no report.");
  const report = JSON.parse(readFileSync(reportFile, "utf8"));
  return report.testResults.flatMap((file) =>
    file.assertionResults
      .filter((test) => test.status === "passed")
      .map((test) => test.fullName ?? [...test.ancestorTitles, test.title].join(" ")),
  );
}

const folder = mkdtempSync(join(tmpdir(), "race-tests-"));
const reportFile = join(folder, "report.json");
const started = Date.now();
try {
  for (let run = 1; run <= runs; run++) {
    const runStarted = Date.now();
    console.log(`Race tests, run ${run} of ${runs}`);
    rmSync(reportFile, { force: true });
    const result = spawnSync(
      "npx",
      [
        "vitest",
        "run",
        "--config",
        "vitest.data.config.mts",
        "--testNamePattern",
        pattern,
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${reportFile}`,
        ...files,
      ],
      { stdio: "inherit" },
    );
    const seconds = Math.round((Date.now() - runStarted) / 1000);
    if (result.status !== 0) {
      console.error(`Run ${run} failed after ${seconds} s.`);
      process.exitCode = result.status ?? 1;
      break;
    }
    const passed = passedNames(reportFile);
    const counts = rows.map((row) => [
      row,
      passed.filter((name) => name.includes(`(${row})`)).length,
    ]);
    const wrong = counts.filter(([row, count]) => count !== expected[row]);
    console.log(`Run ${run}: ${counts.map(([row, count]) => `${row} ${count}`).join(", ")}.`);
    if (wrong.length > 0) {
      for (const [row, count] of wrong) {
        console.error(`Run ${run}: ${row} expected ${expected[row]} passed tests, got ${count}.`);
      }
      console.error("A tag was renamed, dropped or added, or a test was skipped.");
      process.exitCode = 1;
      break;
    }
    console.log(`Run ${run} passed in ${seconds} s.`);
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
if (!process.exitCode) {
  console.log(`All ${runs} runs passed in ${Math.round((Date.now() - started) / 1000)} s.`);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
