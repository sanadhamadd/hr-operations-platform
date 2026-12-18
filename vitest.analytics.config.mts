import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The analytics explain run (`npm run analytics:explain`): kept out of the unit, integration, data
// and evaluation suites, none of which match tests/analytics/**/*.explain.ts. It runs against the
// local MongoDB container, in a database of its own that it creates and drops.
export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["tests/analytics/**/*.explain.ts"],
    globalSetup: ["tests/data/global-setup.ts"],
    fileParallelism: false,
    // The run prints each pipeline's timing, which the report leaves out; show it on a pass too.
    silent: false,
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
