import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Runs against the local Supabase services (`npm run supabase:start`) and a production build
// (`npm run build`), which the global setup serves with `next start`.
export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["tests/integration/**/*.test.ts"],
    globalSetup: ["tests/integration/global-setup.ts"],
    fileParallelism: false,
    // Each test's time in the log, so a slow file shows where its minutes go.
    reporters: ["verbose"],
    testTimeout: 30_000,
    hookTimeout: 90_000,
  },
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
