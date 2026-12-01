import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import { readTimeLimitMs } from "@/lib/data/access/read-limits";
import type { Db } from "@/lib/data/internal/connection";
import { DataUnavailable, readAccessData } from "@/lib/data/internal/policy";

import { createTestDatabase, type TestDatabase } from "./support";

/*
 * A read held past its time limit, on the real server, ends as DataUnavailable within about the
 * limit, not when the query would have finished (A5). The read is held by a server-side sleep. If
 * the server refuses server-side JavaScript, the case is skipped with a warning, never silently;
 * the unit test in src/lib/data/access/data-unavailable.test.ts covers the mapping either way.
 */

const slowCollection = "readTimeLimitProbe";
const slow = { $where: "sleep(3000) || true" };

let db: TestDatabase;
let root: Db;
let serverSleeps = false;

beforeAll(async () => {
  db = await createTestDatabase(import.meta.url);
  root = await db.as("root");
  await root.collection(slowCollection).insertOne({ probe: true });
  try {
    // A quick probe: a short sleep either runs or is refused at once.
    await root.collection(slowCollection).find({ $where: "sleep(10) || true" }).toArray();
    serverSleeps = true;
  } catch (error) {
    console.warn(
      `Skipping the read time limit test: this server refuses server-side JavaScript (${
        (error as Error).message
      }).`,
    );
  }
});

afterAll(async () => {
  await db?.drop();
});

describe("a read held past its time limit", () => {
  it("is DataUnavailable within about the limit", async (context) => {
    if (!serverSleeps) {
      context.skip();
      return;
    }
    const started = Date.now();
    await expect(
      readAccessData(() =>
        root.collection(slowCollection).find(slow, { maxTimeMS: readTimeLimitMs }).toArray(),
      ),
    ).rejects.toBeInstanceOf(DataUnavailable);
    expect(Date.now() - started).toBeLessThan(readTimeLimitMs + 900);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
