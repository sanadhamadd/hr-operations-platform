import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Runs against the local MongoDB container (`npm run data:start`). Each test file works in its own
// database, so files may run in parallel.
export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["tests/data/**/*.test.ts"],
    globalSetup: ["tests/data/global-setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
