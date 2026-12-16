import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { localModel, type Embedder } from "./index";

/*
 * The local model's embedder. Its files must already be in the model directory, each with the
 * hash localModel records; any file missing or different stops the load before the runtime opens
 * it. The runtime itself is told to read local files only, so a load can never fetch anything.
 */

/** Where the model's files sit inside the model directory. */
export function modelFolder(directory: string): string {
  return join(resolve(directory), ...localModel.repository.split("/"));
}

/** Refuses a model directory missing any of the model's files, or holding a different one. */
export function verifyModelFiles(directory: string): void {
  const folder = modelFolder(directory);
  const files = Object.entries(localModel.files);
  const missing = files.find(([file]) => !existsSync(join(folder, file)));
  if (missing) {
    throw new Error(`The embedding model is missing ${missing[0]}; run npm run embeddings:fetch.`);
  }
  for (const [file, expected] of files) {
    const actual = createHash("sha256")
      .update(readFileSync(join(folder, file)))
      .digest("hex");
    if (actual !== expected) {
      throw new Error(`The embedding model's ${file} is not the pinned file; fetch it again.`);
    }
  }
}

type Extract = (
  texts: string[],
  options: { pooling: "cls"; normalize: true },
) => Promise<{ tolist(): unknown }>;

/**
 * Opens the model's runtime on the files in `directory`, local files only. It does not check the
 * hashes, so it is exported only for the test that shows it never fetches.
 */
export async function openExtractor(directory: string): Promise<Extract> {
  const { env, pipeline } = await import("@huggingface/transformers");
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = `${resolve(directory)}/`;
  env.useFSCache = false;
  env.useBrowserCache = false;
  const extractor = await pipeline("feature-extraction", localModel.repository, {
    dtype: "q8",
    local_files_only: true,
  });
  return extractor as unknown as Extract;
}

/** The embedder of the local model in `directory`: bge's [CLS] vector, scaled to length 1. */
export async function loadLocalEmbedder(directory: string): Promise<Embedder> {
  verifyModelFiles(directory);
  const extract = await openExtractor(directory);
  const embed = async (texts: string[]) => {
    if (texts.length === 0) return [];
    const output = await extract(texts, { pooling: "cls", normalize: true });
    const vectors = output.tolist() as number[][];
    if (
      vectors.length !== texts.length ||
      vectors.some((v) => v.length !== localModel.dimensions)
    ) {
      throw new Error("The embedding model returned vectors of an unexpected shape.");
    }
    return vectors;
  };
  return {
    model: localModel.id,
    dimensions: localModel.dimensions,
    embedPassages: (texts) => embed([...texts]),
    embedQuery: async (text) => (await embed([`${localModel.queryPrefix}${text}`]))[0]!,
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
