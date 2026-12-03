import type {
  ClientSession,
  Collection,
  CountDocumentsOptions,
  Db,
  Document,
  Filter,
  FindOneAndUpdateOptions,
  FindOptions,
  InsertOneOptions,
  MongoClient,
  Sort,
  UpdateFilter,
  UpdateOptions,
  UpdateResult,
  WithId,
} from "mongodb";

import { collections, orgGuardIds } from "../collections";

export type OrgGuardId = (typeof orgGuardIds)[number];

/** The most documents one findMany call may return. */
export const maxFindManyLimit = 1_000;

type NoSession<T> = Omit<T, "session">;

/**
 * A stored document whose _id may be of any type: people use ObjectIds, memberships the Supabase
 * user id string. The driver's default typing would allow ObjectIds only, and `unknown` collapses
 * its filter types to `never`, so `any` is the type that works here.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type StoredDocument = { _id?: any } & Document;

/**
 * A collection bound to the transaction's session. It returns documents and plain result objects
 * only, never a cursor, collection or database, so nothing reachable from it can run a query
 * outside the transaction. Any session the caller passes is replaced by the transaction's.
 */
export type Handle = {
  findOne(
    filter: Filter<StoredDocument>,
    options?: NoSession<FindOptions>,
  ): Promise<WithId<StoredDocument> | null>;
  findMany(
    filter: Filter<StoredDocument>,
    options: { limit: number; projection?: Document; sort?: Sort },
  ): Promise<WithId<StoredDocument>[]>;
  countDocuments(
    filter: Filter<StoredDocument>,
    options?: NoSession<CountDocumentsOptions>,
  ): Promise<number>;
  insertOne(
    document: Document,
    options?: NoSession<InsertOneOptions>,
  ): Promise<{ acknowledged: boolean; insertedId: unknown }>;
  updateOne(
    filter: Filter<StoredDocument>,
    update: UpdateFilter<StoredDocument>,
    options?: NoSession<UpdateOptions>,
  ): Promise<UpdateResult>;
  updateMany(
    filter: Filter<StoredDocument>,
    update: UpdateFilter<StoredDocument>,
    options?: NoSession<UpdateOptions>,
  ): Promise<UpdateResult>;
  findOneAndUpdate(
    filter: Filter<StoredDocument>,
    update: UpdateFilter<StoredDocument>,
    options?: NoSession<Omit<FindOneAndUpdateOptions, "includeResultMetadata">>,
  ): Promise<WithId<StoredDocument> | null>;
};

/** What a transaction's callback receives, and all it receives. */
/** A read-only view of a collection the transaction may consult but never write. */
export type ReadHandle = Pick<Handle, "findOne" | "findMany" | "countDocuments">;

export type Tx = {
  people: Handle;
  memberships: Handle;
  auditEvents: Handle;
  departments: Handle;
  locations: Handle;
  /** Who holds people.manage. Only the command-line provisioner writes it, so it is read-only here. */
  permissions: ReadHandle;
  /**
   * Advances each guard's version. Every transaction that could break an organisation-wide
   * invariant must touch its guard: two such transactions then write the same document, so the
   * second conflicts and is retried on a fresh snapshot, where its invariant check sees the first.
   * Guards are seeded by migration and never created here; a missing guard is an error.
   */
  touchGuards(names: readonly OrgGuardId[]): Promise<void>;
};

/** The people service's context: the shared handles and its one, narrow registry write. */
export type PeopleTx = Tx & {
  /**
   * The people service's one write to the trust registry: removes the password expiry an
   * authenticator reset recorded for `userId`, only while the entry still has exactly `expected`
   * (its expiry and version), the expiry is after `now` and no factor is trusted, and moves the
   * version on. Returns whether it did. It can only take an allowance away; nothing else in the
   * registry is reachable from this context.
   */
  clearPasswordExpiry(
    userId: string,
    expected: { expiresAt: Date; version: number },
    now: Date,
  ): Promise<boolean>;
};

/**
 * The provisioner's transaction context: the same handles, except that permissions is writable,
 * plus the factor trust registry. Only the command-line provisioner receives it (a scan in
 * transaction.test.ts), so grants and trusted factors change only from the command line.
 */
export type ProvisionerTx = Omit<Tx, "permissions"> & {
  permissions: Handle;
  factorTrust: Handle;
};

function bind(
  collection: Collection<StoredDocument>,
  session: ClientSession,
  assertOpen: () => void,
): Handle {
  // Every call first checks that its attempt is still open, so a callback that outlives its
  // attempt (abandoned at the time limit, or replaced by a retry) can no longer write.
  return Object.freeze({
    findOne: async (filter, options) => {
      assertOpen();
      return collection.findOne(filter, { ...options, session });
    },
    findMany: async (filter, options) => {
      assertOpen();
      const { limit, projection, sort } = options ?? {};
      if (!Number.isInteger(limit) || limit < 1 || limit > maxFindManyLimit) {
        throw new Error(`findMany needs a limit between 1 and ${maxFindManyLimit}.`);
      }
      return collection.find(filter, { limit, projection, sort, session }).toArray();
    },
    countDocuments: async (filter, options) => {
      assertOpen();
      return collection.countDocuments(filter, { ...options, session });
    },
    insertOne: async (document, options) => {
      assertOpen();
      const { acknowledged, insertedId } = await collection.insertOne(document, {
        ...options,
        session,
      });
      return { acknowledged, insertedId };
    },
    updateOne: async (filter, update, options) => {
      assertOpen();
      return collection.updateOne(filter, update, { ...options, session });
    },
    updateMany: async (filter, update, options) => {
      assertOpen();
      return collection.updateMany(filter, update, { ...options, session });
    },
    findOneAndUpdate: async (filter, update, options) => {
      assertOpen();
      return collection.findOneAndUpdate(filter, update, {
        ...options,
        includeResultMetadata: false,
        session,
      });
    },
  } satisfies Handle);
}

function readOnly(handle: Handle): ReadHandle {
  return Object.freeze({
    findOne: handle.findOne,
    findMany: handle.findMany,
    countDocuments: handle.countDocuments,
  });
}

/** Builds the transaction context for one attempt. Exported for the shape tests only. */
export function transactionContext(
  db: Db,
  session: ClientSession,
  assertOpen: () => void = () => {},
): PeopleTx {
  const guards = db.collection<{ _id: string; version: number; updatedAt: Date }>(
    collections.orgGuards,
  );
  const factorTrust = db.collection<{ _id: string }>(collections.factorTrust);

  return Object.freeze({
    people: bind(db.collection<StoredDocument>(collections.people), session, assertOpen),
    memberships: bind(db.collection<StoredDocument>(collections.memberships), session, assertOpen),
    auditEvents: bind(db.collection<StoredDocument>(collections.auditEvents), session, assertOpen),
    departments: bind(db.collection<StoredDocument>(collections.departments), session, assertOpen),
    locations: bind(db.collection<StoredDocument>(collections.locations), session, assertOpen),
    permissions: readOnly(
      bind(db.collection<StoredDocument>(collections.permissions), session, assertOpen),
    ),
    async clearPasswordExpiry(userId, { expiresAt, version }, now) {
      assertOpen();
      const { matchedCount } = await factorTrust.updateOne(
        {
          _id: userId,
          version,
          passwordExpiresAt: { $eq: expiresAt, $gt: now },
          trustedFactorIds: { $size: 0 },
        },
        { $unset: { passwordExpiresAt: "" }, $set: { updatedAt: now }, $inc: { version: 1 } },
        { session },
      );
      return matchedCount === 1;
    },
    async touchGuards(names: readonly OrgGuardId[]) {
      for (const name of names) {
        assertOpen();
        if (!(orgGuardIds as readonly string[]).includes(name)) {
          throw new Error(`Unknown organisation guard: ${name}.`);
        }
        const { matchedCount } = await guards.updateOne(
          { _id: name },
          { $inc: { version: 1 }, $set: { updatedAt: new Date() } },
          { session },
        );
        if (matchedCount === 0) {
          throw new Error(`Organisation guard ${name} is missing; it is created by migration.`);
        }
      }
    },
  });
}

/** The provisioner's context for one attempt. Exported for the shape tests only. */
export function provisionerContext(
  db: Db,
  session: ClientSession,
  assertOpen: () => void = () => {},
): ProvisionerTx {
  // The provisioner writes the registry through its own handle, not the people service's clear.
  const shared: Partial<PeopleTx> = { ...transactionContext(db, session, assertOpen) };
  delete shared.clearPasswordExpiry;
  return Object.freeze({
    ...(shared as Tx),
    permissions: bind(db.collection<StoredDocument>(collections.permissions), session, assertOpen),
    factorTrust: bind(db.collection<StoredDocument>(collections.factorTrust), session, assertOpen),
  });
}

/** A transaction, with every retry, ran past its time limit and was abandoned. */
export class TransactionTimeLimit extends Error {
  constructor(limitMs: number) {
    super(`The transaction did not finish within ${limitMs} ms and was abandoned.`);
    this.name = "TransactionTimeLimit";
  }
}

/** The default time limit for one transaction, every retry and the commit included. */
export const defaultTransactionTimeLimitMs = 10_000;

/**
 * Runs one attempt of `work` until it settles or the deadline passes. When either happens the
 * attempt is closed: its handles refuse every further call, so an abandoned callback cannot write
 * outside the transaction or into a retry. A late failure of the abandoned callback is ignored.
 */
function attempt<T>(
  work: (assertOpen: () => void) => Promise<T>,
  deadline: number,
  limitMs: number,
): Promise<T> {
  let open = true;
  const assertOpen = () => {
    if (!open) throw new TransactionTimeLimit(limitMs);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => {
        open = false;
        reject(new TransactionTimeLimit(limitMs));
      },
      Math.max(0, deadline - Date.now()),
    );
  });
  const running = work(assertOpen);
  running.catch(() => {});
  return Promise.race([running, expiry]).finally(() => {
    open = false;
    clearTimeout(timer);
  });
}

/**
 * Runs `work` as one multi-document transaction: snapshot reads, majority writes, primary only.
 *
 * The driver retries the whole callback after a transient error, such as a write conflict with a
 * concurrent transaction, and retries the commit when its outcome is unknown. So the callback must
 * contain database work through `tx` only: a Supabase call, an email or an outbox send inside it
 * would run again on every retry.
 *
 * Every attempt and the commit share one time limit. An attempt that is still running at the
 * limit is abandoned with TransactionTimeLimit, which is not retried, so the driver aborts the
 * transaction instead of retrying for up to two minutes; no attempt starts after the limit.
 *
 * The client is the people admin user's. Privileged modules must not query it directly; the scan
 * in transaction.test.ts refuses .db(), .collection() and sessions anywhere else in privileged/.
 */
export function inTransaction<T>(
  client: MongoClient,
  database: string,
  work: (tx: PeopleTx) => Promise<T>,
  options: { timeLimitMs?: number } = {},
): Promise<T> {
  return run(client, database, transactionContext, work, options);
}

/**
 * The same transaction for the command-line provisioner, whose context can write permissions.
 * Its client is the provisioner user's; nothing else may call it (scan in transaction.test.ts).
 */
export function inProvisionerTransaction<T>(
  client: MongoClient,
  database: string,
  work: (tx: ProvisionerTx) => Promise<T>,
  options: { timeLimitMs?: number } = {},
): Promise<T> {
  return run(client, database, provisionerContext, work, options);
}

async function run<C, T>(
  client: MongoClient,
  database: string,
  context: (db: Db, session: ClientSession, assertOpen: () => void) => C,
  work: (tx: C) => Promise<T>,
  { timeLimitMs = defaultTransactionTimeLimitMs }: { timeLimitMs?: number },
): Promise<T> {
  const db = client.db(database);
  const deadline = Date.now() + timeLimitMs;
  return client.withSession((session) =>
    session.withTransaction(
      () => {
        if (Date.now() >= deadline) throw new TransactionTimeLimit(timeLimitMs);
        return attempt(
          (assertOpen) => work(context(db, session, assertOpen)),
          deadline,
          timeLimitMs,
        );
      },
      {
        readConcern: { level: "snapshot" },
        writeConcern: { w: "majority" },
        readPreference: "primary",
        maxCommitTimeMS: timeLimitMs,
      },
    ),
  );
}

/**
 * A collection's validator settings, or null when the collection does not exist. It reads
 * collection options only, never documents, so the provisioner can refuse to write before the
 * migration that creates a collection has run: an insert would otherwise create it unvalidated.
 */
export async function collectionRules(
  client: MongoClient,
  database: string,
  name: string,
): Promise<{ validator?: Document; validationLevel?: string; validationAction?: string } | null> {
  const [info] = await client
    .db(database)
    .listCollections({ name }, { nameOnly: false, authorizedCollections: true })
    .toArray();
  return info ? ((info as { options?: Document }).options ?? {}) : null;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
