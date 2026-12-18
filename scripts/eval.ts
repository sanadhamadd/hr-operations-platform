/*
 * `npm run eval -- [--retriever keyword|vector|hybrid] [--set <dir>] [--holdout] [--out <file>]
 * [--refresh-embeddings]`: runs the retrieval evaluation against the local MongoDB container. With
 * no options it runs the keyword retriever over the dev set and writes
 * tests/eval/reports/keyword.json. --set reads a set kept elsewhere; --holdout prints and writes
 * only the metrics. The vector retriever reads the committed embeddings cache; with
 * --refresh-embeddings the fetched local model fills it instead. `npm run eval -- --compare`
 * writes tests/eval/reports/comparison.md from the committed dev reports, without a database.
 * `--retriever answers` runs the answer evaluation, which takes the dev set only.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  const value = args[at + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value.`);
  return value;
};

try {
  const known = new Set([
    "--retriever",
    "--set",
    "--holdout",
    "--out",
    "--refresh-embeddings",
    "--compare",
  ]);
  const unknown = args.filter((arg) => arg.startsWith("--") && !known.has(arg));
  if (unknown.length > 0) throw new Error(`Unknown option ${unknown[0]}.`);
  if (args.includes("--compare")) {
    if (args.length > 1) throw new Error("--compare takes no other option.");
    const run = spawnSync(
      process.execPath,
      [
        "--experimental-transform-types",
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        "--disable-warning=ExperimentalWarning",
        join("tests", "eval", "compare.ts"),
      ],
      { stdio: "inherit" },
    );
    process.exit(run.status ?? 1);
  }
  const retriever = option("--retriever") ?? "keyword";
  const file = join("tests", "eval", `${retriever}.eval.ts`);
  if (!/^[a-z]+$/.test(retriever) || !existsSync(file)) {
    throw new Error(`There is no ${retriever} retriever to evaluate.`);
  }
  if (retriever === "answers" && (args.includes("--holdout") || args.includes("--set"))) {
    throw new Error(
      "The answer evaluation runs on the dev set only; it takes no --holdout or --set.",
    );
  }
  const set = option("--set");
  const out = option("--out");
  const run = spawnSync("npx", ["vitest", "run", "--config", "vitest.eval.config.mts", file], {
    stdio: "inherit",
    env: {
      ...process.env,
      ...(set ? { EVAL_SET_DIR: resolve(set) } : {}),
      ...(out ? { EVAL_OUT: resolve(out) } : {}),
      EVAL_HOLDOUT: args.includes("--holdout") ? "1" : "",
      EVAL_REFRESH_EMBEDDINGS: args.includes("--refresh-embeddings") ? "1" : "",
    },
  });
  process.exitCode = run.status ?? 1;
} catch (error) {
  console.error(
    `Evaluation did not run: ${error instanceof Error ? error.message : "unknown error"}`,
  );
  process.exitCode = 1;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
