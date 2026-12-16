import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { Embedder } from "../data/eval-loader";

/*
 * The committed embeddings of an evaluation set, so the evaluation runs the local model's vectors
 * without the model: every passage and question the run embeds is looked up by its model, its role
 * (passage or question) and its exact text. A text the cache lacks stops the run, unless a source
 * embedder is given to refresh it; a refreshed cache holds exactly what the run used.
 */

type CacheFile = { model: string; dimensions: number; vectors: Record<string, string> };

/** The key of a text: its model, its role and its words, hashed. */
export function cacheKey(model: string, role: "passage" | "query", text: string): string {
  return createHash("sha256").update(`${model}\n${role}\n${text}`).digest("hex");
}

// Hex rather than base64: a long run of mixed letters and digits can read as an id the repository
// scan forbids, and hex has no capitals.
const encode = (vector: number[]) => Buffer.from(new Float32Array(vector).buffer).toString("hex");

function decode(text: string, dimensions: number): number[] {
  const bytes = Buffer.from(text, "hex");
  if (bytes.length !== dimensions * 4) throw new Error("A cached vector has the wrong length.");
  // Copied first: a pooled buffer may not start on a 4-byte boundary.
  const floats = new Float32Array(Uint8Array.from(bytes).buffer);
  return [...floats];
}

export type CachedEmbedder = Embedder & {
  /** Writes the cache back with exactly the texts this run embedded; only after a refresh. */
  save(): void;
};

export function createCachedEmbedder({
  file,
  model,
  dimensions,
  source,
}: {
  file: string;
  model: string;
  dimensions: number;
  /** The embedder that fills a missing text; without it, a missing text is an error. */
  source?: Embedder;
}): CachedEmbedder {
  if (source && (source.model !== model || source.dimensions !== dimensions)) {
    throw new Error("The refreshing embedder is not the cache's model.");
  }
  const stored: CacheFile = existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as CacheFile)
    : { model, dimensions, vectors: {} };
  if (stored.model !== model || stored.dimensions !== dimensions) {
    throw new Error(`${file} holds ${stored.model} vectors, not ${model}.`);
  }
  const used = new Map<string, string>();

  async function lookUp(role: "passage" | "query", texts: readonly string[]) {
    const keys = texts.map((text) => cacheKey(model, role, text));
    const missing = texts.filter((_, i) => !(keys[i]! in stored.vectors) && !used.has(keys[i]!));
    if (missing.length > 0) {
      if (!source) {
        throw new Error(
          // A count and a key prefix only: the words may be a holdout question's.
          `${missing.length} texts are not in ${file}, the first with key ` +
            `${cacheKey(model, role, missing[0]!).slice(0, 8)}. ` +
            "Run npm run eval -- --retriever vector --refresh-embeddings with the model fetched.",
        );
      }
      const made =
        role === "query"
          ? await Promise.all(missing.map((text) => source.embedQuery(text)))
          : await source.embedPassages(missing);
      missing.forEach((text, i) => used.set(cacheKey(model, role, text), encode(made[i]!)));
    }
    return keys.map((key) => {
      const encoded = used.get(key) ?? stored.vectors[key]!;
      used.set(key, encoded);
      return decode(encoded, dimensions);
    });
  }

  return {
    model,
    dimensions,
    embedPassages: (texts) => lookUp("passage", texts),
    embedQuery: async (text) => (await lookUp("query", [text]))[0]!,
    save() {
      if (!source) throw new Error("Only a refreshed cache is written.");
      const vectors = Object.fromEntries([...used].sort(([a], [b]) => a.localeCompare(b)));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ model, dimensions, vectors }, null, 2)}\n`);
    },
  };
}

/**
 * An evaluation run's embedder: the committed cache, with the local model filling any text it
 * lacks when `refresh` is set. `finish` writes the cache back only after a refresh of the dev
 * set, so a set kept elsewhere, such as the holdout, never leaves its texts in the repository.
 */
export async function evalEmbedder({
  file,
  model,
  dimensions,
  refresh,
  outsideSet,
  loadSource,
}: {
  file: string;
  model: string;
  dimensions: number;
  refresh: boolean;
  /** True for any set but the committed dev set. */
  outsideSet: boolean;
  /** Loads the local model; called only when refreshing. */
  loadSource: () => Promise<Embedder>;
}): Promise<{ embedder: CachedEmbedder; finish(): void }> {
  const embedder = createCachedEmbedder({
    file,
    model,
    dimensions,
    source: refresh ? await loadSource() : undefined,
  });
  return {
    embedder,
    finish() {
      if (refresh && !outsideSet) embedder.save();
    },
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
