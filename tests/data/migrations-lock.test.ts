import { afterEach, describe, expect, it } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  applyMigrations,
  applyMigrationsWithTestHooks,
  type Migration,
} from "@/lib/data/internal/migrations";

import { createTestDatabase, type TestDatabase } from "./support";

const opened: TestDatabase[] = [];

async function freshDatabase(tag: string) {
  const db = await createTestDatabase(import.meta.url, { tag, migrations: [] });
  opened.push(db);
  return { db, admin: await db.as("admin"), root: await db.as("root") };
}

afterEach(async () => {
  await Promise.all(opened.splice(0).map((db) => db.drop()));
});

// For the tests that must keep their lease. Under the full suite's load, one lock write was
// measured taking 1.5 s, and the server sets the new expiry from when the write started, so a 1 s
// lease could lapse inside a single slow renewal. 3 s leaves twice the worst seen.
const steady = { lockTtlMs: 3_000, lockRenewMs: 300 };
// For the renewal test, which holds the lock past two leases. A 3 s lease lapsed there under load
// when one renewal came late, so its lease is 10 s, more than six times the slowest lock write
// seen. Renewed every 400 ms, it lapses only if no renewal lands for over 9 s.
const renewedLease = { lockTtlMs: 10_000, lockRenewMs: 400 };
// For the tests that lose the lock on purpose: the test itself fails a renewal, takes the lock or
// expires it, so the lease never has to lapse on its own and is long enough that it can't before
// migration 1 starts. Renewed often, so a renewal follows the test's change quickly.
const lostOnPurpose = { lockTtlMs: 10_000, lockRenewMs: 100 };
// For the one test that needs a real lapse: a blocked event loop sends no renewal, so the lease
// runs out on the server. The busy wait outlasts the lease by 2 s, more than the slowest lock
// write seen, so even a renewal sent just before the loop blocked has expired by its end.
const lapsing = { lockTtlMs: 3_000, lockRenewMs: 300 };
const busyMs = lapsing.lockTtlMs + 2_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/**
 * How long a test waits for a renewal after it takes or expires the lock. A renewal already past
 * beforeRenew when the test writes can land after it, match nothing and mark the lease lost; no
 * renewal follows a lost lease, so the wait would never end. Either way the outcome is the same:
 * the loss is marked already, or the recording transaction refuses to record. So the wait is
 * capped, and the cap only bounds how long a test waits for a renewal that may never come.
 */
const renewalWaitMs = 2_000;
/** Lets every callback already queued run, without waiting on the clock. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * A beforeRenew hook and a way to wait for the next renewal it sees, so a test waits for a renewal
 * to happen instead of sleeping and hoping one did. Arm it before the change the renewal is to
 * find, so a renewal that starts just after the change is not missed.
 */
function renewalWatch() {
  let next: (() => void) | undefined;
  return {
    beforeRenew: async () => {
      next?.();
      next = undefined;
    },
    nextRenewal: () => new Promise<void>((resolve) => (next = resolve)),
  };
}

function migration(id: number, calls: number[], up: () => Promise<void> = async () => {}) {
  return {
    id,
    name: `migration ${id}`,
    async up() {
      calls.push(id);
      await up();
    },
  } satisfies Migration;
}

const recordedIds = async (root: Db) =>
  (await root.collection(collections.schemaMigrations).find({}).toArray()).map(
    (record) => record._id as unknown as number,
  );
const lockOf = (root: Db) => root.collection(collections.schemaMigrationLocks).findOne({});

describe("migration test hooks", () => {
  it("are refused outside the test runner", async () => {
    const { admin } = await freshDatabase("hooks_refused");
    const previous = process.env.NODE_ENV;
    try {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      expect(() => applyMigrationsWithTestHooks(admin, [], {}, {})).toThrow(/test runner/);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = previous;
    }
  });
});

// Each case runs real lock writes; under a loaded machine a lock write has taken 1.5 s. So no case
// counts on a lease lapsing by itself unless that is its rule, none waits a fixed time for a
// renewal it can wait for instead, and each gets room well beyond its own waits.
describe("the migration lock lease", { timeout: 60_000 }, () => {
  it(
    "is renewed past several leases, and holds off a second runner meanwhile",
    { timeout: 90_000 },
    async () => {
      const { db, admin, root } = await freshDatabase("renewed");
      const calls: number[] = [];
      let second: Promise<unknown> | undefined;

      const first = applyMigrations(
        admin,
        [
          migration(1, calls, async () => {
            const other = await db.connectAdmin();
            // Settled at once into a value, so its expected rejection is never left unhandled.
            second = applyMigrations(other, [migration(1, [])], {
              ...steady,
              lockTimeoutMs: 1_500,
              lockPollMs: 50,
            }).then(
              () => "applied",
              (error: unknown) => error,
            );
            // A little over two leases, so it holds only if renewals kept it.
            await sleep(2 * renewedLease.lockTtlMs + 1_000);
          }),
        ],
        renewedLease,
      );

      await expect(first).resolves.toEqual({ applied: [1] });
      expect(String(await second)).toMatch(/holds the lock/);
      expect(await recordedIds(root)).toEqual([1]);
      expect(await lockOf(root)).toBeNull();
    },
  );

  it("is waited for with reads only, so a waiting runner never contends with renewals", async () => {
    const { admin, root } = await freshDatabase("waiting_reads");
    await applyMigrations(admin, [], steady);
    await root.collection<Document>(collections.schemaMigrationLocks).insertOne({
      _id: "migrations" as never,
      owner: "another-runner",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await root.command({ profile: 2 });
    try {
      await expect(
        applyMigrations(admin, [migration(1, [])], {
          ...steady,
          lockTimeoutMs: 400,
          lockPollMs: 50,
        }),
      ).rejects.toThrow(/holds the lock/);
    } finally {
      await root.command({ profile: 0 });
    }
    const writes = await root.collection("system.profile").countDocuments({
      ns: `${root.databaseName}.${collections.schemaMigrationLocks}`,
      op: { $in: ["update", "command"] },
      "command.findAndModify": { $exists: true },
    });
    expect(writes).toBe(0);
    expect(await lockOf(root)).toMatchObject({ owner: "another-runner" });
  });

  it("stops the run when a renewal fails, records nothing and releases the lock", async () => {
    const { admin, root } = await freshDatabase("renewal_fails");
    const calls: number[] = [];
    // Renewals before migration 1 starts succeed, however many run; the first one while it runs
    // fails, and migration 1 waits for that failure rather than for a time.
    let started = false;
    let failed: () => void = () => {};
    const failure = new Promise<void>((resolve) => (failed = resolve));

    await expect(
      applyMigrationsWithTestHooks(
        admin,
        [
          migration(1, calls, async () => {
            started = true;
            await failure;
            await settle();
          }),
          migration(2, calls),
        ],
        lostOnPurpose,
        {
          beforeRenew: async () => {
            if (!started) return;
            failed();
            throw new Error("injected renewal failure");
          },
        },
      ),
    ).rejects.toThrow(/Lost the migration lock \(a renewal failed\)/);

    expect(calls).toEqual([1]);
    expect(await recordedIds(root)).toEqual([]);
    expect(await lockOf(root)).toBeNull();
  });

  it("stops the run when another runner takes the lock, and leaves that runner's lock", async () => {
    const { admin, root } = await freshDatabase("stolen");
    const calls: number[] = [];
    const locks = root.collection(collections.schemaMigrationLocks);
    const watch = renewalWatch();

    await expect(
      applyMigrationsWithTestHooks(
        admin,
        [
          migration(1, calls, async () => {
            const renewal = watch.nextRenewal();
            await locks.updateOne({ _id: "migrations" as never }, { $set: { owner: "thief" } });
            await Promise.race([renewal, sleep(renewalWaitMs)]);
          }),
          migration(2, calls),
        ],
        lostOnPurpose,
        { beforeRenew: watch.beforeRenew },
      ),
    ).rejects.toThrow(/Lost the migration lock \(it expired or another runner took it\)/);

    expect(calls).toEqual([1]);
    expect(await recordedIds(root)).toEqual([]);
    expect(await lockOf(root)).toMatchObject({ owner: "thief" });
  });

  it("stops the run when the lease has expired by the time it renews", async () => {
    const { admin, root } = await freshDatabase("expired");
    const calls: number[] = [];
    const locks = root.collection(collections.schemaMigrationLocks);
    const watch = renewalWatch();

    await expect(
      applyMigrationsWithTestHooks(
        admin,
        [
          migration(1, calls, async () => {
            const renewal = watch.nextRenewal();
            await locks.updateOne(
              { _id: "migrations" as never },
              { $set: { expiresAt: new Date(Date.now() - 60_000) } },
            );
            await Promise.race([renewal, sleep(renewalWaitMs)]);
          }),
          migration(2, calls),
        ],
        lostOnPurpose,
        { beforeRenew: watch.beforeRenew },
      ),
    ).rejects.toThrow(/Lost the migration lock \(it expired or another runner took it\)/);

    expect(calls).toEqual([1]);
    expect(await recordedIds(root)).toEqual([]);
  });

  it("is caught by the recording transaction when a blocked event loop stopped every renewal", async () => {
    const { admin, root } = await freshDatabase("blocked_loop");
    const calls: number[] = [];

    await expect(
      applyMigrations(
        admin,
        [
          migration(1, calls, async () => {
            // Busy-wait past the lease: no timer can fire, so no renewal notices anything.
            const until = Date.now() + busyMs;
            while (Date.now() < until) {
              // blocking on purpose
            }
          }),
          migration(2, calls),
        ],
        lapsing,
      ),
    ).rejects.toThrow(/Lost the migration lock \(it expired or another runner took it\)/);

    expect(calls).toEqual([1]);
    expect(await recordedIds(root)).toEqual([]);
  });

  it("can be taken by a second runner once its holder stops renewing", async () => {
    const { admin, root } = await freshDatabase("taken_after_expiry");
    await root.collection(collections.schemaMigrationLocks).insertOne({
      _id: "migrations" as never,
      owner: "stalled runner",
      expiresAt: new Date(Date.now() + 200),
    });

    // The second runner keeps its own lease steadily, and gives up well before the test's own
    // limit, so a runner that never takes over fails here rather than running out of time.
    await expect(
      applyMigrations(admin, [migration(1, [])], {
        ...steady,
        lockTimeoutMs: 10_000,
        lockPollMs: 50,
      }),
    ).resolves.toEqual({ applied: [1] });
    expect(await lockOf(root)).toBeNull();
  });

  it.each([[{ lockTtlMs: 300, lockRenewMs: 300 }], [{ lockTtlMs: 300, lockRenewMs: 0 }]])(
    "refuses a renewal interval that is not shorter than the lease: %o",
    async (options) => {
      const { admin, root } = await freshDatabase("bad_interval");
      const calls: number[] = [];

      await expect(applyMigrations(admin, [migration(1, calls)], options)).rejects.toThrow(
        /lockRenewMs/,
      );
      expect(calls).toEqual([]);
      expect(await lockOf(root)).toBeNull();
    },
  );
});

describe("recording a migration", () => {
  it("stops at its time limit instead of retrying for minutes, recording nothing", async () => {
    const { admin, root } = await freshDatabase("record_limit");
    const calls: number[] = [];
    let release: (() => Promise<void>) | undefined;

    // While migration 1 runs, another transaction holds an uncommitted record with the same id,
    // so the runner's record write keeps meeting a write conflict.
    const blocking = migration(1, calls, async () => {
      const session = root.client.startSession();
      session.startTransaction();
      await root
        .collection<{ _id: number; name: string; appliedAt: Date }>(collections.schemaMigrations)
        .insertOne({ _id: 1, name: "migration 1", appliedAt: new Date() }, { session });
      release = async () => {
        await session.abortTransaction();
        await session.endSession();
      };
    });

    try {
      await expect(
        applyMigrations(admin, [blocking], { ...steady, recordTimeLimitMs: 300 }),
      ).rejects.toThrow(/did not finish within 300 ms/);
    } finally {
      await release?.();
    }
    expect(calls).toEqual([1]);
    expect(await recordedIds(root)).toEqual([]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
