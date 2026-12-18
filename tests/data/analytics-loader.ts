import { inject } from "vitest";

import { analyticsWindow } from "@/lib/data/internal/analytics/banding";
import { helpfulPipeline, outcomesPipeline } from "@/lib/data/internal/analytics/pipelines";
import { collections } from "@/lib/data/internal/collections";
import { createMongoClient, type Db } from "@/lib/data/internal/connection";

import { createTestDatabase } from "./support";

/*
 * What the analytics explain run (tests/analytics) needs from the data layer, which it may not
 * import itself: the pipelines as the application runs them, the window, and a fresh database
 * on the local container with every migration applied. The root URL never leaves this file; the
 * run sees only its host.
 */

export { analyticsWindow, collections, helpfulPipeline, outcomesPipeline };

/** The host of the container's root URL, for the run's local-only check. */
export function containerHost(): string {
  return new URL(inject("mongoRootUrl")).hostname;
}

/** The databases on the container now. */
export async function databaseNames(): Promise<string[]> {
  const client = createMongoClient(inject("mongoRootUrl"));
  try {
    const { databases } = await client.db("admin").admin().listDatabases({ nameOnly: true });
    return databases.map((database) => database.name);
  } finally {
    await client.close();
  }
}

export type ExplainDatabase = {
  name: string;
  root: Db;
  /** An ObjectId for 24 hex characters, made by the driver without this file importing it. */
  objectId: (hex: string) => unknown;
  drop(): Promise<void>;
};

/** A fresh database for `fileUrl`, created with every migration, as the data tests make theirs. */
export async function createExplainDatabase(fileUrl: string): Promise<ExplainDatabase> {
  const db = await createTestDatabase(fileUrl);
  const root = await db.as("root");
  const { insertedId } = await root.collection("idSource").insertOne({});
  await root.collection("idSource").drop();
  const ObjectIdClass = insertedId.constructor as new (hex: string) => unknown;
  return { name: db.name, root, objectId: (hex) => new ObjectIdClass(hex), drop: () => db.drop() };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
