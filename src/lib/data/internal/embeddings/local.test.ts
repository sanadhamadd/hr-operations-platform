import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { localWasmPaths } from "./local";

/*
 * Where the WebAssembly runtime's files are said to be: the installed copy, as a local file URL,
 * found at run time, so a bundled server finds the same folder and nothing points at a CDN.
 */

describe("the WebAssembly runtime's files", () => {
  it("are the installed copy, as a local file: URL", () => {
    const paths = localWasmPaths();
    expect(paths).toMatch(/^file:\/\/\/.*\/node_modules\/onnxruntime-web\/dist\/$/);
    expect(existsSync(fileURLToPath(paths))).toBe(true);
    expect(paths).not.toMatch(/https?:/);
  });

  it("are refused when the copy found is not installed in the project itself", () => {
    // From a folder inside the project, resolution climbs to the project's node_modules, which
    // is not that folder's own: the loader then stops, and asking is unavailable.
    expect(() => localWasmPaths(join(process.cwd(), "src"))).toThrow(/not the one installed/);
  });

  it("are found by a name a bundler cannot rewrite into a module number", () => {
    const source = readFileSync(
      join(process.cwd(), "src/lib/data/internal/embeddings/local.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/resolve\(\s*["'`]onnxruntime-web["'`]\s*\)/);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
