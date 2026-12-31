import { spawnSync } from "node:child_process";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import { isServerError, type Db, type Document } from "@/lib/data/internal/connection";
import {
  createRequestService,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";
import { reconcileFailureLine, reconcileRequests } from "@/lib/data/internal/reconcile-requests";
import {
  keptUntil,
  retentionFailureLine,
  runRetentionCommand,
} from "@/lib/data/internal/retention";

import { addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import { as, publish, requestOf, type Member, type Published } from "./request-fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * A read of the retention or reconcile command that runs out of time. Their reads carry a time
 * limit and run outside any transaction, so a run can stop partway. It must stop with an error
 * that says so, never print a report as if it had finished, and exit non-zero; and running it
 * again must finish the job, dating what the first run didn't reach and moving nothing it did.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
let service: RequestService;
let hrOnly: Published;
let hrOne: Member;
const ended: { id: string; at: Date }[] = [];

const start = new Date("2027-03-01T09:00:00Z");
const clock = { at: start };
const reason = { reason: "Closed for the time-limit check.", requestId: "req-timeout" };
/** The command's clock: later than now, as a run's is. */
const now = new Date(Date.now() + 86_400_000);

/** The driver's class for an error the server sent, taken from a real one in beforeAll. */
let ServerError: new (fields: Document) => Error;
/** What a read past its time limit rejects with, as the server sends it. */
const timedOut = () =>
  new ServerError({
    message: "operation exceeded time limit",
    ok: 0,
    code: 50,
    codeName: "MaxTimeMSExpired",
  });

/**
 * Makes the `nth` read of `collection` (counted from 1) reject as timed out, on every client in
 * this process: the command makes its reads through the driver's collection, never a wrapper.
 */
function timeOutRead(probe: Db, collection: string, nth: number) {
  const prototype = Object.getPrototypeOf(probe.collection(collection)) as {
    find: (...args: unknown[]) => { collectionName?: string; toArray: () => Promise<unknown> };
  };
  const find = prototype.find;
  let reads = 0;
  return vi.spyOn(prototype, "find").mockImplementation(function (
    this: { collectionName: string },
    ...args: unknown[]
  ) {
    const cursor = find.apply(this, args);
    if (this.collectionName === collection && ++reads === nth) {
      cursor.toArray = () => Promise.reject(timedOut());
    }
    return cursor;
  });
}

const answersExpiry = async (requestId: string) =>
  (await root.collection<Document>(collections.requestAnswers).findOne({ _id: requestId as never }))
    ?.expiresAt as Date | undefined;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const sample = await root.command({ notACommand: 1 }).catch((error: unknown) => error as Error);
  ServerError = sample.constructor as typeof ServerError;
  const requestsDb = await db.as("requests");
  org = await addOrg(root);
  service = createRequestService({
    client: requestsDb.client,
    database: db.name,
    now: () => clock.at,
  });
  hrOne = await addMember(root, org, { role: "hr", permissions: [] });
  hrOnly = await publish(root, org, start, true);
  // Three ended requests, each closed a minute apart, so each has its own date to be given.
  for (let i = 0; i < 3; i += 1) {
    const id = await requestOf(service, root, await addMember(root, org), hrOnly);
    clock.at = new Date(start.getTime() + (i + 1) * 60_000);
    await service.closeRequest(
      as(hrOne),
      { requestId: id, version: 1, stepIndex: 0, stepKind: "hr" },
      reason,
    );
    ended.push({ id, at: clock.at });
    clock.at = start;
  }
}, 180_000);

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db?.drop();
});

describe("a retention run whose read runs out of time", () => {
  it("stops with an error, prints no report, and a second run finishes the job", async () => {
    const retention = await db.connect("retention");
    const lines: string[] = [];
    const print = (line: string) => lines.push(line);
    try {
      // The second request's decisions read times out: the first is dated, the rest not. The
      // command reads requests in id order, so that is the order they are reached in.
      const byId = [...ended].sort((a, b) => (a.id < b.id ? -1 : 1));
      timeOutRead(retention.client.db(db.name), collections.requestDecisions, 2);
      const failure = await runRetentionCommand(retention.client, db.name, {
        apply: true,
        now,
        serverTime: async () => now,
        print,
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(isServerError(failure, 50)).toBe(true);
      expect(lines).toEqual([]);
      // What the command prints instead names the error and nothing else.
      expect(retentionFailureLine(failure)).toBe(
        "Retention stopped (MongoServerError). Check the database is running and the settings are right.",
      );
      expect(await answersExpiry(byId[0]!.id)).toEqual(keptUntil(byId[0]!.at));
      expect(await answersExpiry(byId[1]!.id)).toBeUndefined();
      expect(await answersExpiry(byId[2]!.id)).toBeUndefined();

      // Run again, with nothing timing out: every request dated once, at its own date.
      vi.restoreAllMocks();
      const clean = await runRetentionCommand(retention.client, db.name, {
        apply: true,
        now,
        serverTime: async () => now,
        print,
      });
      expect(clean).toBe(true);
      for (const request of ended) {
        expect(await answersExpiry(request.id)).toEqual(keptUntil(request.at));
      }
      // The first run's dates stood: the second dated only the answers and notes of the two it
      // hadn't reached.
      expect(lines).toEqual([expect.stringMatching(/^Dated 4 answer and note documents;/)]);
    } finally {
      await retention.client.close();
    }
  });
});

describe("a reconcile run whose read runs out of time", () => {
  it("rejects rather than answering with the requests it reached", async () => {
    const admin = await db.as("admin");
    timeOutRead(admin, collections.auditEvents, 2);
    const failure = await reconcileRequests(admin).then(
      () => null,
      (error: unknown) => error,
    );
    expect(isServerError(failure, 50)).toBe(true);
    expect(reconcileFailureLine(failure)).toBe(
      "Reconciliation stopped (MongoServerError). Check the database is running and the settings are right.",
    );
    vi.restoreAllMocks();
    expect(await reconcileRequests(admin)).toEqual([]);
  });
});

describe("each command, run as it is run", () => {
  /** Runs `npm run <script>` with exactly `env` added, and returns its exit code and error output. */
  const run = (script: string, env: Record<string, string>) => {
    const result = spawnSync("npm", ["run", "--silent", script], {
      env: { ...process.env, ...env },
      encoding: "utf8",
      timeout: 60_000,
    });
    // npm's own warnings aside, what the command wrote to its error output, line by line.
    const errors = result.stderr
      .split("\n")
      .filter((line) => line && !line.startsWith("npm warn "));
    return { status: result.status, errors };
  };
  // This suite's database, reached with a wrong password: the run's first read fails.
  const port = process.env.HR_DATA_PORT || "27018";

  it("retention stops with its failure line and exit code 1 when the database refuses it", () => {
    const url = `mongodb://hr-retention:wrong-password@127.0.0.1:${port}/${db.name}?authSource=${db.name}&directConnection=true`;
    const { status, errors } = run("data:retention", {
      MONGODB_RETENTION_URL: url,
      MONGODB_DATABASE: db.name,
    });
    expect(status).toBe(1);
    expect(errors).toEqual([
      "Retention stopped (MongoServerError). Check the database is running and the settings are right.",
    ]);
  }, 90_000);

  it("reconcile stops with its failure line and exit code 1 when the database refuses it", () => {
    const { status, errors } = run("data:reconcile-requests", {
      HR_DATA_PORT: port,
      MONGODB_DATABASE: db.name,
      MONGODB_ADMIN_PASSWORD: "wrong-password",
    });
    expect(status).toBe(1);
    expect(errors).toEqual([
      "Reconciliation stopped (MongoServerError). Check the database is running and the settings are right.",
    ]);
  }, 90_000);
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
