import { afterEach, describe, expect, it, vi } from "vitest";

import { openExtractor } from "./local";

/*
 * The model runtime as a stand-in, to show what the embedder does when the native runtime is not
 * there: it stops, with no network call, rather than fall back to WebAssembly, whose files come
 * from a public CDN by default.
 */

const runtime = vi.hoisted(() => ({
  env: {
    backends: { onnx: {} as { versions?: Record<string, string>; wasm?: Record<string, unknown> } },
  } as Record<string, unknown> & { backends: { onnx: Record<string, unknown> } },
  pipeline: vi.fn(async () => async () => ({ tolist: () => [] })),
}));
vi.mock("@huggingface/transformers", () => runtime);

const fetcher = vi.fn(async () => {
  throw new Error("A fetch was attempted.");
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetcher.mockClear();
  runtime.pipeline.mockClear();
});

describe("loading the model", () => {
  it("stops without a network call when the native runtime is not there", async () => {
    vi.stubGlobal("fetch", fetcher);
    // Only the WebAssembly runtime, as when the native binding fails to load.
    runtime.env.backends.onnx = { versions: { common: "1.30.0", web: "1.31.0" }, wasm: {} };
    await expect(openExtractor("/nowhere")).rejects.toThrow(/native ONNX runtime/);
    expect(runtime.pipeline).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("runs on the native CPU runtime, with WebAssembly's files pointed at the local copy", async () => {
    vi.stubGlobal("fetch", fetcher);
    const wasm: Record<string, unknown> = {};
    runtime.env.backends.onnx = { versions: { common: "1.30.0", node: "1.30.0" }, wasm };
    await openExtractor("/nowhere");
    expect(runtime.pipeline).toHaveBeenCalledWith(
      "feature-extraction",
      expect.any(String),
      expect.objectContaining({ device: "cpu", local_files_only: true }),
    );
    expect(String(wasm.wasmPaths)).toMatch(/^file:\/\/.*\/onnxruntime-web\/dist\/$/);
    expect(runtime.env.allowRemoteModels).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
