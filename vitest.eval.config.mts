import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The retrieval evaluation (`npm run eval`): kept out of the unit, integration and data suites,
// which never match tests/eval. It runs against the local MongoDB container, like the data tests,
// one file at a time, since a run loads a whole corpus and waits for its search index.
export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["tests/eval/**/*.test.ts", "tests/eval/**/*.eval.ts"],
    globalSetup: ["tests/data/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
