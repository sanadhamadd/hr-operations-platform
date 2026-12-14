/*
 * An embedding model, as the indexer and the search will use it. None is configured yet: chunks
 * are stored without embeddings until a model is chosen, and a chunk whose text changes drops the
 * embedding it had, so no stored vector ever describes old text.
 */

export type EmbeddingProvider = {
  /** The model's name, stored beside every embedding it makes. */
  model: string;
  /** How many numbers each embedding has. */
  dimensions: number;
  /** Embeddings of stored text, in the model's document mode, one per text in order. */
  embedDocuments(texts: readonly string[]): Promise<number[][]>;
  /** The embedding of a question, in the model's query mode. */
  embedQuery(text: string): Promise<number[]>;
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
