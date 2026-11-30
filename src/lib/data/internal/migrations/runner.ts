import { randomUUID } from "node:crypto";

import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { errorCodes, isServerError } from "../connection";
import { ensureCollection } from "./helpers";
import { MigrationError, type Migration } from "./types";

type MigrationRecord = { _id: number; name: string; appliedAt: Date };
type MigrationLock = { _id: string; owner: string; expiresAt: Date };

const lockId = "migrations";

export type ApplyOptions = {
  /** How long a lock stays valid; a runner that crashed releases it after this time. */
  lockTtlMs?: number;
  /** How often the holder renews its lease while migrations run; shorter than lockTtlMs. */
  lockRenewMs?: number;
  /**
   * How long recording one migration may take, every retry and the commit included. Past it the
   * run stops with the migration unrecorded (it reruns next time), instead of retrying for minutes.
   */
  recordTimeLimitMs?: number;
  /** How long to wait for another runner's lock before giving up. */
  lockTimeoutMs?: number;
  lockPollMs?: number;
  owner?: string;
};

/** Pause and failure points for tests; only applyMigrationsWithTestHooks accepts them. */
export type MigrationTestHooks = {
  /** Runs before each renewal, so a test can make one fail. */
  beforeRenew?: () => Promise<void>;
};

export type ApplyResult = { applied: number[] };

/**
 * Applies the migrations the database has not recorded, in id order, under a lock.
 *
 * Concurrent runners serialise on the lock: the second one waits, re-reads the records and finds
 * nothing left to apply. Before applying anything, the runner refuses a database that records a
 * migration the code does not have, or records an id under a different name. It stops at the
 * first failing migration, which stays unrecorded, so later migrations do not run and the next
 * run retries from that point.
 *
 * The lock is a lease the holder keeps renewing while migrations run. If a renewal fails, or the
 * lease expired or was taken over, the run stops before the next migration (fencing): a migration
 * is recorded only in a transaction that also proves the lease is still this runner's, so a
 * migration that ran while the lease was lost stays unrecorded and is repeated next time (every
 * up() is idempotent). A migration already running cannot be interrupted.
 */
export function applyMigrations(
  db: Db,
  migrations: readonly Migration[],
  options: ApplyOptions = {},
): Promise<ApplyResult> {
  return runMigrations(db, migrations, options, {});
}

/** The same run with test hooks. It refuses to run outside the test runner. */
export function applyMigrationsWithTestHooks(
  db: Db,
  migrations: readonly Migration[],
  options: ApplyOptions,
  hooks: MigrationTestHooks,
): Promise<ApplyResult> {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("Migration test hooks are available only under the test runner.");
  }
  return runMigrations(db, migrations, options, hooks);
}

async function runMigrations(
  db: Db,
  migrations: readonly Migration[],
  options: ApplyOptions,
  hooks: MigrationTestHooks,
): Promise<ApplyResult> {
  assertOrdered(migrations);
  const ttlMs = options.lockTtlMs ?? 10 * 60_000;
  const renewMs = options.lockRenewMs ?? Math.floor(ttlMs / 3);
  if (!(renewMs > 0 && renewMs < ttlMs)) {
    throw new MigrationError("lockRenewMs must be greater than zero and shorter than lockTtlMs.");
  }
  await ensureBookkeeping(db);

  const owner = options.owner ?? randomUUID();
  await acquireLock(db, owner, {
    ttlMs,
    timeoutMs: options.lockTimeoutMs ?? 60_000,
    pollMs: options.lockPollMs ?? 250,
  });
  const lease = new Lease(
    db,
    owner,
    ttlMs,
    renewMs,
    options.recordTimeLimitMs ?? 10_000,
    hooks.beforeRenew,
  );

  try {
    const records = db.collection<MigrationRecord>(collections.schemaMigrations);
    const recorded = await records.find({}, { sort: { _id: 1 } }).toArray();
    assertRecordsMatch(recorded, migrations);

    const recordedIds = new Set(recorded.map((record) => record._id));
    const applied: number[] = [];

    for (const migration of migrations) {
      if (recordedIds.has(migration.id)) continue;

      await lease.renew();
      // A lease lost while up() runs cannot stop it: the loss is only noticed afterwards, before
      // anything is recorded. So every migration must be idempotent, and short against the lease.
      try {
        await migration.up(db);
      } catch (error) {
        throw new MigrationError(`Migration ${migration.id} (${migration.name}) failed.`, {
          cause: error,
        });
      }

      lease.assertHeld();
      await lease.record({ _id: migration.id, name: migration.name, appliedAt: new Date() });
      applied.push(migration.id);
    }

    return { applied };
  } finally {
    lease.stop();
    // A failed release must never hide the run's own outcome; an unreleased lease just expires.
    await releaseLock(db, owner).catch(() => {});
  }
}

/** The server's error code for an operation that ran past its maxTimeMS. */
const maxTimeExpired = 50;

const lostLock = (why: string) =>
  new MigrationError(`Lost the migration lock (${why}); no further migration runs.`);

/** The filter that matches the lock only while this runner holds an unexpired lease. */
const heldBy = (owner: string): Document => ({
  _id: lockId,
  owner,
  $expr: { $gt: ["$expiresAt", "$$NOW"] },
});

/** Sets this runner as the holder for another `ttlMs`, on the server's clock. */
const leaseFor = (owner: string, ttlMs: number): Document[] => [
  { $set: { owner, expiresAt: { $add: ["$$NOW", ttlMs] } } },
];

// The same settings as the people service's transactions: snapshot reads and majority writes.
const recordTransaction = {
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
  readPreference: "primary",
} as const;

/**
 * Keeps the lease while migrations run. Each renewal is scheduled only after the previous one
 * finishes, so renewals never overlap. Once a renewal fails the lease is treated as lost for good.
 */
class Lease {
  private lost: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly owner: string,
    private readonly ttlMs: number,
    private readonly renewMs: number,
    private readonly recordTimeLimitMs: number,
    private readonly beforeRenew?: () => Promise<void>,
  ) {
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped || this.lost) return;
    this.timer = setTimeout(() => {
      this.renew()
        .catch(() => {})
        .finally(() => this.schedule());
    }, this.renewMs);
    this.timer.unref?.();
  }

  /** Throws when a renewal has failed, or when the lease is no longer this runner's. */
  assertHeld(): void {
    if (this.lost) throw lostLock(this.lost);
  }

  async renew(): Promise<void> {
    this.assertHeld();
    try {
      await this.beforeRenew?.();
      const { matchedCount } = await this.db
        .collection(collections.schemaMigrationLocks)
        .updateOne(heldBy(this.owner), leaseFor(this.owner, this.ttlMs));
      if (matchedCount === 0) this.lost ??= "it expired or another runner took it";
    } catch {
      this.lost ??= "a renewal failed";
    }
    this.assertHeld();
  }

  /** Records a migration only together with a renewal that proves the lease is still held. */
  async record(record: MigrationRecord): Promise<void> {
    const db = this.db;
    const limitMs = this.recordTimeLimitMs;
    const deadline = Date.now() + limitMs;
    const timedOut = () =>
      new MigrationError(
        `Recording a migration did not finish within ${limitMs} ms; no further migration runs.`,
      );
    try {
      await db.client.withSession((session) =>
        session.withTransaction(
          async () => {
            // Checked on every retry, so contention cannot keep the record write retrying for minutes.
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw timedOut();
            const { matchedCount } = await db
              .collection(collections.schemaMigrationLocks)
              .updateOne(heldBy(this.owner), leaseFor(this.owner, this.ttlMs), {
                session,
                maxTimeMS: remaining,
              });
            if (matchedCount === 0) {
              this.lost ??= "it expired or another runner took it";
              throw lostLock(this.lost);
            }
            await db.collection<MigrationRecord>(collections.schemaMigrations).insertOne(record, {
              session,
              maxTimeMS: Math.max(1, deadline - Date.now()),
            });
          },
          { ...recordTransaction, maxCommitTimeMS: limitMs },
        ),
      );
    } catch (error) {
      // An operation that ran out of its server-side time (maxTimeMS) is the same outcome.
      // A lost lock, or the limit itself, keeps its own message.
      if (error instanceof MigrationError) throw error;
      if (isServerError(error, maxTimeExpired) || Date.now() >= deadline) throw timedOut();
      throw error;
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}

function assertOrdered(migrations: readonly Migration[]): void {
  let previous = 0;
  for (const migration of migrations) {
    if (!Number.isInteger(migration.id) || migration.id <= previous) {
      throw new MigrationError(
        `Migration ids must be positive integers in strictly increasing order; found ${migration.id} after ${previous}.`,
      );
    }
    if (!migration.name.trim()) {
      throw new MigrationError(`Migration ${migration.id} has no name.`);
    }
    previous = migration.id;
  }
}

function assertRecordsMatch(
  recorded: readonly MigrationRecord[],
  migrations: readonly Migration[],
): void {
  const known = new Map(migrations.map((migration) => [migration.id, migration.name]));

  for (const record of recorded) {
    const name = known.get(record._id);
    if (name === undefined) {
      throw new MigrationError(
        `The database records migration ${record._id} (${record.name}), which this code does not have.`,
      );
    }
    if (name !== record.name) {
      throw new MigrationError(
        `Migration ${record._id} is recorded as "${record.name}" but is named "${name}" in the code. ` +
          "Merged migrations must not be renamed or edited.",
      );
    }
  }
}

async function ensureBookkeeping(db: Db): Promise<void> {
  await ensureCollection(db, collections.schemaMigrations, {
    bsonType: "object",
    additionalProperties: false,
    required: ["_id", "name", "appliedAt"],
    properties: {
      _id: { bsonType: "int", minimum: 1 },
      name: { bsonType: "string", minLength: 1 },
      appliedAt: { bsonType: "date" },
    },
  });
  await ensureCollection(db, collections.schemaMigrationLocks, {
    bsonType: "object",
    additionalProperties: false,
    required: ["_id", "owner", "expiresAt"],
    properties: {
      _id: { bsonType: "string" },
      owner: { bsonType: "string", minLength: 1 },
      expiresAt: { bsonType: "date" },
    },
  });
}

async function acquireLock(
  db: Db,
  owner: string,
  timing: { ttlMs: number; timeoutMs: number; pollMs: number },
): Promise<void> {
  const locks = db.collection(collections.schemaMigrationLocks);
  const deadline = Date.now() + timing.timeoutMs;

  for (;;) {
    // While another runner holds an unexpired lease, wait with reads only. Writing the held lock
    // on every poll (as a no-op takeover) contended with the holder's renewals; under load one
    // renewal stalled past the lease and the holder lost a lock it was still using.
    const held = await locks.findOne({
      _id: lockId,
      owner: { $ne: owner },
      $expr: { $gt: ["$expiresAt", "$$NOW"] },
    } as Document);
    if (held) {
      if (Date.now() >= deadline) {
        throw new MigrationError("Another migration runner holds the lock; try again later.");
      }
      await new Promise((resolve) => setTimeout(resolve, timing.pollMs));
      continue;
    }

    // One step on the server's clock: create the lock, or take over one whose lease has expired
    // (its holder crashed or stalled); a held, unexpired lock is left as it is. The returned owner
    // says which happened.
    const free = { $or: [{ $not: ["$expiresAt"] }, { $lt: ["$expiresAt", "$$NOW"] }] };
    let lock: Document | null = null;
    try {
      lock = await locks.findOneAndUpdate(
        { _id: lockId } as Document,
        [
          {
            $set: {
              owner: { $cond: [free, owner, "$owner"] },
              expiresAt: { $cond: [free, { $add: ["$$NOW", timing.ttlMs] }, "$expiresAt"] },
            },
          },
        ],
        { upsert: true, returnDocument: "after" },
      );
    } catch (error) {
      // Two first runners upserting at once: the loser sees the winner's lock on the next pass.
      if (!isServerError(error, errorCodes.duplicateKey)) throw error;
    }
    if (lock?.owner === owner) return;

    if (Date.now() >= deadline) {
      throw new MigrationError("Another migration runner holds the lock; try again later.");
    }
    await new Promise((resolve) => setTimeout(resolve, timing.pollMs));
  }
}

/** Releases the lock only if this runner still owns it, so it never frees a successor's lock. */
async function releaseLock(db: Db, owner: string): Promise<void> {
  await db
    .collection<MigrationLock>(collections.schemaMigrationLocks)
    .deleteOne({ _id: lockId, owner });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
