import { createHash } from "node:crypto";

import type { Document } from "mongodb";

/*
 * Embeddings: the vectors that let search find a chunk by meaning rather than shared words. An
 * embedder turns passages (the chunks' text) and questions into vectors of one model; a vector is
 * only ever compared with vectors of the same model, so every stored vector carries its model's
 * name and every vector search filters on it.
 *
 * The model runs locally, from files fetched once by hand and checked against the hashes below
 * before every load (see local.ts and fetch.ts); nothing here reaches the network. Tests use the
 * fake embedder, which needs no model at all.
 */

export type Embedder = {
  /** The name stored beside every vector this embedder makes. */
  model: string;
  dimensions: number;
  /** Vectors for stored text, in the order given. */
  embedPassages(texts: readonly string[]): Promise<number[][]>;
  /** The vector for a question, to search the stored vectors with. */
  embedQuery(text: string): Promise<number[]>;
};

/** The local model: what is fetched, from where, and the hash each file must have. */
const revision = "ea104dacec62c0de699686887e3f920caeb4f3e3";

export const localModel = {
  /**
   * The name stored with each vector. It carries the revision, so pinning another revision
   * changes the name and every chunk is embedded again by the new files.
   */
  id: `bge-small-en-v1.5-q8@${revision.slice(0, 12)}`,
  repository: "Xenova/bge-small-en-v1.5",
  /** A commit of the repository, never a branch, so the files cannot change under us. */
  revision,
  dimensions: 384,
  /** The model's own instruction for questions; passages are embedded without it. */
  queryPrefix: "Represent this sentence for searching relevant passages: ",
  /** Each file the model needs, by its SHA-256. */
  files: Object.fromEntries(
    (
      [
        ["fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350", "config.json"],
        ["d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66", "tokenizer.json"],
        [
          "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
          "tokenizer_config.json",
        ],
        [
          "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3",
          "special_tokens_map.json",
        ],
        [
          "6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4",
          "onnx/model_quantized.onnx",
        ],
      ] as const
    ).map(([sha256, file]) => [file, sha256]),
  ) as Readonly<Record<string, string>>,
} as const;

/** The chunk kinds search may return; any other kind is never scored. */
export const searchableKinds = ["policy_section", "faq_answer", "faq_phrasing"] as const;

/** Passages embedded per call. */
export const embedBatchSize = 32;

/**
 * The filter a vector search runs with, inside the search itself: searchable kinds only, vectors
 * of `model` only, and, unless `audiences` is null (a reader of every audience), only chunks for
 * one of the reader's audiences.
 */
export function vectorFilter(model: string, audiences: readonly string[] | null): Document {
  return {
    $and: [
      { kind: { $in: [...searchableKinds] } },
      { embeddingModel: { $eq: model } },
      ...(audiences ? [{ audiences: { $in: [...audiences] } }] : []),
    ],
  };
}

/** Whether `vector` is one `embedder` could have made: the right length, every value finite. */
export function isVectorOf(embedder: Pick<Embedder, "dimensions">, vector: unknown): boolean {
  return (
    Array.isArray(vector) &&
    vector.length === embedder.dimensions &&
    vector.every((value) => typeof value === "number" && Number.isFinite(value))
  );
}

/**
 * A model-free embedder for tests: each word sets one hashed position, and the vector is scaled
 * to length 1, so texts sharing words are near and texts sharing none are not. The same text
 * always gives the same vector.
 */
export function createFakeEmbedder({
  model = "fake-words-v1",
  dimensions = localModel.dimensions,
}: { model?: string; dimensions?: number } = {}): Embedder {
  const embed = (text: string) => {
    const vector = new Array<number>(dimensions).fill(0);
    for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      const position = createHash("sha256").update(word).digest().readUInt32BE(0) % dimensions;
      vector[position]! += 1;
    }
    const length = Math.hypot(...vector);
    // A text with no words still gets a valid vector, pointing nowhere in particular.
    return length === 0 ? vector.map((_, i) => (i === 0 ? 1 : 0)) : vector.map((v) => v / length);
  };
  return {
    model,
    dimensions,
    embedPassages: async (texts) => texts.map(embed),
    embedQuery: async (text) => embed(text),
  };
}

/**
 * The local model's embedder, from the files in `directory`, checked against their hashes first.
 * Loaded on demand, so a process that never embeds never loads the model's runtime.
 */
export async function loadLocalEmbedder(directory: string): Promise<Embedder> {
  const { loadLocalEmbedder: load } = await import("./local");
  return load(directory);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
