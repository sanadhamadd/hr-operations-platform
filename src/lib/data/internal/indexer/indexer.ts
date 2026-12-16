import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  Double,
  type ChangeStream,
  type ClientSession,
  type Document,
  type MongoClient,
  type ObjectId,
  type ResumeToken,
  type Timestamp,
} from "mongodb";

import { collections } from "../collections";
import { readDataConfig } from "../config";
import { createMongoClient, errorCodes, isServerError } from "../connection";
import { embedBatchSize, isVectorOf, loadLocalEmbedder, type Embedder } from "../embeddings";
import { answerKey, streamStateId } from "../migrations/0014-knowledge-chunks";

/*
 * The indexer, and the only module that reads MONGODB_INDEXER_URL. It follows the content outbox
 * and keeps the searchable chunks equal to what members may read now: the sections of each
 * policy's published version, and the answer and phrasings of each FAQ that is not merged, with
 * the FAQ's audiences. Drafts are never read.
 *
 * Every rebuild reads the source's current record, never the event, so replays, duplicates and
 * events out of order all end in the same chunks. A rebuild is one transaction that also writes
 * the source's version in indexerState: two rebuilds of one source conflict and one retries, and
 * a rebuild that read an older version than the one recorded changes nothing.
 *
 * Its place in the outbox is stored after each event, so a restart resumes where it stopped and
 * at worst rebuilds one source again. With no stored place, or one the server no longer keeps, it
 * notes the time, rebuilds everything, and follows the outbox from that time, so a change made
 * while it rebuilt is not missed.
 *
 * Given an embedder, it also gives each chunk the vector of its text, after the rebuild and
 * outside its transaction, since a model is slow. A vector is written only onto the very text it
 * was made from and only if no vector of the same model is there yet, so a vector made from text
 * that changed meanwhile is dropped and the next pass embeds the new text. A chunk that cannot be
 * embedded stays searchable by keyword, and the next reconcile tries it again.
 */

/** The indexer's database user, as setup.ts creates it; a data test keeps the two equal. */
export const indexerUser = "hr-indexer";

type SourceKind = "policy" | "faq";
type ChunkKind = "policy_section" | "faq_answer" | "faq_phrasing";

/** A chunk as a rebuild wants it, before it is stored. */
type WantedChunk = {
  kind: ChunkKind;
  key: string;
  text: string;
  heading?: string;
  audiences: string[];
  needsReview: boolean;
};

/** What a source should have now: its version and its chunks, or nothing when it has none. */
type WantedSource = { version: number | null; chunks: WantedChunk[] };

/** "missing": the source could not be read, so it has no chunks and no built version. */
export type RebuildResult = "rebuilt" | "unchanged" | "older" | "missing";

/**
 * `unreadable` counts sources the listing found but their rebuild read as missing, twice: they
 * are left unbuilt, so the next reconcile tries them again.
 */
export type ReconcileResult = {
  sources: number;
  removed: number;
  failed: number;
  unreadable: number;
};

type FailureHandler = (source: { kind: SourceKind; sourceId: ObjectId }, error: unknown) => void;
/** Hears of chunks that could not be embedded, by the sources they belong to. */
type EmbedFailureHandler = (sourceIds: ObjectId[], error: unknown) => void;

/** What one embedding pass did: chunks given a vector, and chunks it could not embed. */
export type EmbedResult = { embedded: number; failed: number };

export type Indexer = {
  /** Rebuilds one source's chunks from its current record. */
  rebuild(kind: SourceKind, sourceId: ObjectId): Promise<RebuildResult>;
  /**
   * Rebuilds every policy and FAQ and removes the chunks of sources that no longer exist. With
   * `force`, sources already built at their current version are rebuilt too. A source that
   * cannot be rebuilt loses its chunks and built version, is counted in `failed` and reported to
   * `onFailure`, and the rest go on; a lost connection still stops it. `beforeSweep` runs after
   * the rebuilds and before the removal, so a test can make a change in between.
   */
  reconcile(options?: {
    force?: boolean;
    beforeSweep?: () => Promise<void>;
    onFailure?: FailureHandler;
    onEmbedFailure?: EmbedFailureHandler;
  }): Promise<ReconcileResult>;
  /**
   * Gives every chunk without a vector of the embedder's model one; reconcile ends with this, and
   * following does it for each source it rebuilds. Without an embedder it does nothing.
   */
  embed(options?: {
    sourceId?: ObjectId;
    onEmbedFailure?: EmbedFailureHandler;
  }): Promise<EmbedResult>;
  /**
   * Follows the content outbox until `signal` aborts, rebuilding each event's source and storing
   * the place after it. `onIdle` is called whenever it has caught up. A source that cannot be
   * rebuilt does not stop it: its chunks and built version are removed, so search finds nothing
   * older than the source and the next reconcile retries it; `onFailure` hears of it, and
   * following goes on. It also reconciles once it is following, and again every
   * `reconcileEveryMs` (six hours unless given); a reconcile that fails is reported to
   * `onReconcileFailure` and tried again at the next interval. Losing the connection still stops it.
   */
  follow(options: {
    signal: AbortSignal;
    onIdle?: () => void;
    onFailure?: FailureHandler;
    onEmbedFailure?: EmbedFailureHandler;
    reconcileEveryMs?: number;
    onReconciled?: (result: ReconcileResult) => void;
    onReconcileFailure?: (error: unknown) => void;
  }): Promise<void>;
};

type FollowOptions = Parameters<Indexer["follow"]>[0];

/** Errors that mean the server could not be reached, after which no rebuild can succeed. */
const connectionErrors = new Set([
  "MongoNetworkError",
  "MongoNetworkTimeoutError",
  "MongoServerSelectionError",
  "MongoNotConnectedError",
  "MongoTopologyClosedError",
]);
const connectionLost = (error: unknown) =>
  error instanceof Error && connectionErrors.has(error.name);

/** How long one wait for new outbox records lasts, so an abort is noticed promptly. */
const followWaitMs = 500;
/** How often the place is stored while no outbox records arrive. */
const idlePlaceMs = 30_000;
/** Attempts at one rebuild when two indexers insert the same new chunk at once. */
const rebuildAttempts = 3;
/** How often a following indexer rebuilds everything, catching any source a failure left out. */
export const reconcileEveryMs = 6 * 60 * 60 * 1_000;
/** How long reconcile waits before reading a listed source that its rebuild read as missing. */
const missingRetryMs = 200;
/** Sources read per page by reconcile. */
const reconcilePage = 200;

/** The server no longer holds the stored place in the outbox (ChangeStreamHistoryLost). */
const historyLost = 286;

const stateId = (kind: SourceKind, sourceId: ObjectId) => `${kind}:${String(sourceId)}`;

/** The key of a phrasing's chunk: its words without case or repeated spaces, hashed. */
export function phrasingKey(text: string): string {
  const words = text.toLowerCase().replace(/\s+/g, " ").trim();
  return createHash("sha256").update(words).digest("hex").slice(0, 16);
}

/** The source an outbox record names, from its kind ("policy.published", "faq.edited", ...). */
export function sourceOf(event: Document): { kind: SourceKind; sourceId: ObjectId } | null {
  const kind = typeof event.kind === "string" ? event.kind.split(".")[0] : null;
  const sourceId = event.sourceId as { _bsontype?: unknown } | undefined;
  if ((kind !== "policy" && kind !== "faq") || sourceId?._bsontype !== "ObjectId") return null;
  return { kind, sourceId: sourceId as ObjectId };
}

export function createIndexer({
  client,
  database,
  embedder,
}: {
  client: MongoClient;
  database: string;
  embedder?: Embedder;
}) {
  assertIndexerClient(client, database);
  const db = client.db(database);
  const chunks = db.collection(collections.knowledgeChunks);
  const state = db.collection(collections.indexerState);

  async function inTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = client.startSession();
    try {
      return await session.withTransaction(() => work(session), {
        readConcern: { level: "snapshot" },
        writeConcern: { w: "majority" },
      });
    } finally {
      await session.endSession();
    }
  }

  async function wantedPolicy(sourceId: ObjectId, session: ClientSession): Promise<WantedSource> {
    const policy = await db
      .collection(collections.policies)
      .findOne({ _id: sourceId }, { projection: { published: 1, version: 1 }, session });
    if (!policy) return { version: null, chunks: [] };
    const version = Number(policy.version);
    if (!policy.published) return { version, chunks: [] };
    const published = await db
      .collection(collections.policyVersions)
      .findOne(
        { _id: policy.published.versionId, policyId: sourceId },
        { projection: { sections: 1 }, session },
      );
    // A published version that cannot be read gives no chunks rather than stale ones.
    const sections = (published?.sections ?? []) as {
      sectionId: string;
      heading: string;
      body: string;
    }[];
    return {
      version,
      chunks: sections.map((section) => ({
        kind: "policy_section",
        key: section.sectionId,
        text: `${section.heading}\n\n${section.body}`,
        heading: section.heading,
        audiences: ["all"],
        needsReview: false,
      })),
    };
  }

  async function wantedFaq(sourceId: ObjectId, session: ClientSession): Promise<WantedSource> {
    const faq = await db.collection(collections.faqs).findOne(
      { _id: sourceId },
      {
        projection: { question: 1, answer: 1, phrasings: 1, audiences: 1, status: 1, version: 1 },
        session,
      },
    );
    if (!faq) return { version: null, chunks: [] };
    const version = Number(faq.version);
    if (faq.status !== "active" && faq.status !== "needs_review") return { version, chunks: [] };
    const audiences = (faq.audiences as unknown[]).map(String);
    const needsReview = faq.status === "needs_review";
    // Phrasings that differ only in case or spacing are one chunk.
    const phrasings = [
      ...new Map(
        ((faq.phrasings ?? []) as { text: string }[]).map((p) => [phrasingKey(p.text), p]),
      ).values(),
    ];
    return {
      version,
      chunks: [
        {
          kind: "faq_answer",
          key: answerKey,
          text: `${faq.question}\n\n${faq.answer}`,
          audiences,
          needsReview,
        },
        ...phrasings.map((phrasing): WantedChunk => ({
          kind: "faq_phrasing",
          key: phrasingKey(phrasing.text),
          text: phrasing.text,
          audiences,
          needsReview,
        })),
      ],
    };
  }

  async function rebuildOnce(kind: SourceKind, sourceId: ObjectId): Promise<RebuildResult> {
    return inTransaction(async (session) => {
      const wanted =
        kind === "policy"
          ? await wantedPolicy(sourceId, session)
          : await wantedFaq(sourceId, session);
      const id = stateId(kind, sourceId);
      const recorded = await state.findOne({ _id: id as never }, { session });
      const recordedVersion = recorded ? Number(recorded.sourceVersion) : 0;
      if (wanted.version !== null && recordedVersion > wanted.version) return "older";
      // Built at this version and still holding every chunk: nothing to do. A source whose
      // chunks were lost while its record stayed is built again, so a reconcile repairs it.
      if (
        wanted.version !== null &&
        recordedVersion === wanted.version &&
        (await chunks.countDocuments({ sourceId }, { session })) === wanted.chunks.length
      ) {
        return "unchanged";
      }

      const now = new Date();
      const existing = await chunks
        .find({ sourceId }, { projection: { kind: 1, key: 1, text: 1 }, session })
        .toArray();
      const existingByKey = new Map(existing.map((chunk) => [`${chunk.kind}:${chunk.key}`, chunk]));
      const wantedKeys = new Set(wanted.chunks.map((chunk) => `${chunk.kind}:${chunk.key}`));

      const stale = existing.filter((chunk) => !wantedKeys.has(`${chunk.kind}:${chunk.key}`));
      if (stale.length > 0) {
        await chunks.deleteMany({ _id: { $in: stale.map((chunk) => chunk._id) } }, { session });
      }
      for (const chunk of wanted.chunks) {
        const fields = {
          audiences: chunk.audiences,
          sourceVersion: wanted.version!,
          text: chunk.text,
          needsReview: chunk.needsReview,
          updatedAt: now,
          ...(chunk.heading ? { heading: chunk.heading } : {}),
        };
        const found = existingByKey.get(`${chunk.kind}:${chunk.key}`);
        if (!found) {
          await chunks.insertOne(
            { kind: chunk.kind, sourceId, key: chunk.key, ...fields },
            { session },
          );
          continue;
        }
        // An embedding describes the text it was made from, so changed text loses it.
        const textChanged = found.text !== chunk.text;
        await chunks.updateOne(
          { _id: found._id },
          {
            $set: fields,
            $unset: {
              ...(chunk.heading ? {} : { heading: "" }),
              ...(textChanged ? { embedding: "", embeddingModel: "" } : {}),
            },
          },
          { session },
        );
      }

      // A source that no longer exists keeps no record; any other records the version built.
      if (wanted.version === null) {
        await state.deleteOne({ _id: id as never }, { session });
      } else if (recorded) {
        await state.updateOne(
          { _id: id as never },
          { $set: { sourceVersion: wanted.version, updatedAt: now } },
          { session },
        );
      } else {
        await state.insertOne(
          { _id: id as never, sourceVersion: wanted.version, updatedAt: now },
          { session },
        );
      }
      return wanted.version === null ? "missing" : "rebuilt";
    });
  }

  async function rebuild(kind: SourceKind, sourceId: ObjectId): Promise<RebuildResult> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await rebuildOnce(kind, sourceId);
      } catch (error) {
        // Another indexer inserted the same new record first; reading again sees it.
        if (attempt < rebuildAttempts && isServerError(error, errorCodes.duplicateKey)) continue;
        throw error;
      }
    }
  }

  async function idsOf(collection: string): Promise<ObjectId[]> {
    const ids: ObjectId[] = [];
    let after: ObjectId | null = null;
    for (;;) {
      const page: Document[] = await db
        .collection(collection)
        .find(after ? { _id: { $gt: after } } : {}, {
          projection: { _id: 1 },
          sort: { _id: 1 },
          limit: reconcilePage,
        })
        .toArray();
      for (const row of page) ids.push(row._id as ObjectId);
      if (page.length < reconcilePage) return ids;
      after = page[page.length - 1]!._id as ObjectId;
    }
  }

  /**
   * Removes the chunks and built versions of `sourceId` if, read in one transaction, neither a
   * policy nor an FAQ has that id. A source created since the ids were listed is then seen and
   * kept; its chunks, if any, were built after it existed, so a snapshot that misses the source
   * misses them too and removes nothing of it.
   */
  async function sweep(sourceId: ObjectId): Promise<number> {
    return inTransaction(async (session) => {
      const exists = async (collection: string) =>
        (await db.collection(collection).findOne({ _id: sourceId }, { session })) !== null;
      if ((await exists(collections.policies)) || (await exists(collections.faqs))) return 0;
      const { deletedCount } = await chunks.deleteMany({ sourceId }, { session });
      await state.deleteMany(
        { _id: { $in: [stateId("policy", sourceId), stateId("faq", sourceId)] as never[] } },
        { session },
      );
      return deletedCount;
    });
  }

  async function reconcile({
    force = false,
    beforeSweep,
    onFailure,
    onEmbedFailure,
  }: {
    force?: boolean;
    beforeSweep?: () => Promise<void>;
    onFailure?: FailureHandler;
    onEmbedFailure?: EmbedFailureHandler;
  } = {}): Promise<ReconcileResult> {
    const sources: [SourceKind, ObjectId[]][] = [
      ["policy", await idsOf(collections.policies)],
      ["faq", await idsOf(collections.faqs)],
    ];
    if (force) await state.deleteMany({ _id: { $ne: streamStateId as never } });
    let count = 0;
    let failed = 0;
    let unreadable = 0;
    for (const [kind, ids] of sources) {
      for (const id of ids) {
        // One source that cannot be built must not keep every later one, and the sweep, waiting.
        let result = await rebuildOrReport({ kind, sourceId: id }, onFailure);
        // Listed, yet missing from the rebuild's snapshot: written too recently for that snapshot
        // to hold it. Its outbox record may be older than where following starts, so nothing
        // else would build it; read it once more in a fresh transaction. A rebuild that reads it
        // as missing records no built version, so if it is missing again the next reconcile
        // tries it once more.
        if (result === "missing") {
          await new Promise((resolve) => setTimeout(resolve, missingRetryMs));
          result = await rebuildOrReport({ kind, sourceId: id }, onFailure);
          if (result === "missing") unreadable++;
        }
        if (result === null) failed++;
        count++;
      }
    }
    await beforeSweep?.();
    // Policies and FAQs are never deleted, but a chunk whose source is gone must not be found.
    // The list above may be stale by now, so each candidate is checked again as it is removed.
    const known = new Set(sources.flatMap(([, ids]) => ids.map(String)));
    const stored = (await chunks.distinct("sourceId")) as ObjectId[];
    let removed = 0;
    for (const id of stored.filter((id) => !known.has(String(id)))) removed += await sweep(id);
    // Last, so every chunk the rebuilds left, and any a model change left behind, is embedded.
    await embed({ onEmbedFailure });
    return { sources: count, removed, failed, unreadable };
  }

  async function embed({
    sourceId,
    onEmbedFailure,
  }: { sourceId?: ObjectId; onEmbedFailure?: EmbedFailureHandler } = {}): Promise<EmbedResult> {
    const result = { embedded: 0, failed: 0 };
    if (!embedder) return result;
    const model = embedder.model;
    let after: ObjectId | null = null;
    for (;;) {
      const batch: Document[] = await chunks
        .find(
          {
            ...(sourceId ? { sourceId } : {}),
            ...(after ? { _id: { $gt: after } } : {}),
            embeddingModel: { $ne: model },
          },
          { projection: { _id: 1, sourceId: 1, text: 1 }, sort: { _id: 1 }, limit: embedBatchSize },
        )
        .toArray();
      if (batch.length === 0) return result;
      after = batch[batch.length - 1]!._id as ObjectId;
      try {
        const vectors = await embedder.embedPassages(batch.map((chunk) => String(chunk.text)));
        if (vectors.length !== batch.length || !vectors.every((v) => isVectorOf(embedder, v))) {
          throw new Error(`The ${model} embedder returned vectors of the wrong shape.`);
        }
        for (const [index, chunk] of batch.entries()) {
          // Only onto the text the vector was made from, and never over a vector of this model.
          const { modifiedCount } = await chunks.updateOne(
            { _id: chunk._id, text: chunk.text, embeddingModel: { $ne: model } },
            // Stored as doubles always: a whole number would otherwise be stored as an integer.
            {
              $set: {
                embedding: vectors[index]!.map((value) => new Double(value)),
                embeddingModel: model,
              },
            },
          );
          result.embedded += modifiedCount;
        }
      } catch (error) {
        if (connectionLost(error)) throw error;
        result.failed += batch.length;
        const sources = new Map(batch.map((chunk) => [String(chunk.sourceId), chunk.sourceId]));
        onEmbedFailure?.([...sources.values()] as ObjectId[], error);
      }
      if (batch.length < embedBatchSize) return result;
    }
  }

  async function storedPlace(): Promise<ResumeToken | null> {
    const record = await state.findOne({ _id: streamStateId as never });
    return (record?.resumeToken as ResumeToken | undefined) ?? null;
  }

  async function storePlace(resumeToken: ResumeToken): Promise<void> {
    await state.updateOne(
      { _id: streamStateId as never },
      { $set: { resumeToken, updatedAt: new Date() } },
      { upsert: true },
    );
  }

  /** The cluster's current time, to start following from once a full rebuild is done. */
  async function clusterTime(): Promise<Timestamp> {
    const reply = await db.command({ ping: 1 });
    return reply.operationTime as Timestamp;
  }

  function watch(from: { resumeAfter: ResumeToken } | { startAtOperationTime: Timestamp }) {
    return db
      .collection(collections.contentEvents)
      .watch([{ $match: { operationType: "insert" } }], { ...from, maxAwaitTimeMS: followWaitMs });
  }

  /**
   * Rebuilds a source; a failure other than a lost connection is reported, not thrown, and gives
   * null instead of the rebuild's result.
   */
  async function rebuildOrReport(
    source: { kind: SourceKind; sourceId: ObjectId },
    onFailure: FailureHandler | undefined,
  ): Promise<RebuildResult | null> {
    try {
      return await rebuild(source.kind, source.sourceId);
    } catch (error) {
      if (connectionLost(error)) throw error;
      // Chunks built from an older version may carry an audience or text the source no longer
      // has, so they go with the built version: search then finds nothing of the source until a
      // reconcile builds it again.
      await forget(source.kind, source.sourceId);
      onFailure?.(source, error);
      return null;
    }
  }

  /** Removes a source's chunks and its built version together. */
  async function forget(kind: SourceKind, sourceId: ObjectId): Promise<void> {
    await inTransaction(async (session) => {
      await chunks.deleteMany({ sourceId }, { session });
      await state.deleteOne({ _id: stateId(kind, sourceId) as never }, { session });
    });
  }

  /** Reconciles if one is due; a failure other than a lost connection is reported, not thrown. */
  async function reconcileIfDue(schedule: { next: number }, options: FollowOptions) {
    if (Date.now() < schedule.next) return;
    schedule.next = Date.now() + (options.reconcileEveryMs ?? reconcileEveryMs);
    try {
      options.onReconciled?.(
        await reconcile({ onFailure: options.onFailure, onEmbedFailure: options.onEmbedFailure }),
      );
    } catch (error) {
      if (connectionLost(error)) throw error;
      options.onReconcileFailure?.(error);
    }
  }

  async function drain(
    stream: ChangeStream,
    signal: AbortSignal,
    options: FollowOptions,
    schedule: { next: number },
  ) {
    let last = stream.resumeToken ? JSON.stringify(stream.resumeToken) : null;
    let storedAt = Date.now();
    while (!signal.aborted) {
      // Between events, so a reconcile never runs beside a rebuild of this indexer; the stream
      // is already open, so a change made while it runs is still read afterwards.
      await reconcileIfDue(schedule, options);
      const change = await stream.tryNext();
      if (change) {
        const source = sourceOf((change as { fullDocument?: Document }).fullDocument ?? {});
        if (source && (await rebuildOrReport(source, options.onFailure)) !== null) {
          await embed({ sourceId: source.sourceId, onEmbedFailure: options.onEmbedFailure });
        }
      }
      // The place is stored after the rebuild, so a crash between the two repeats one rebuild.
      // While idle the place still moves with the cluster's clock; storing that now and then
      // keeps a restart from replaying far back, without a write on every wait.
      const token = stream.resumeToken;
      const due = change !== null || Date.now() - storedAt >= idlePlaceMs;
      if (token && due && JSON.stringify(token) !== last) {
        await storePlace(token);
        last = JSON.stringify(token);
        storedAt = Date.now();
      }
      if (!change) options.onIdle?.();
    }
  }

  async function follow(options: FollowOptions) {
    const { signal } = options;
    // The first reconcile runs as soon as the indexer follows, unless a full rebuild just ran.
    const schedule = { next: 0 };
    while (!signal.aborted) {
      const place = await storedPlace();
      let stream: ChangeStream;
      if (place) {
        stream = watch({ resumeAfter: place });
      } else {
        const since = await clusterTime();
        options.onReconciled?.(
          await reconcile({ onFailure: options.onFailure, onEmbedFailure: options.onEmbedFailure }),
        );
        schedule.next = Date.now() + (options.reconcileEveryMs ?? reconcileEveryMs);
        stream = watch({ startAtOperationTime: since });
      }
      try {
        await drain(stream, signal, options, schedule);
      } catch (error) {
        if (!isServerError(error, historyLost)) throw error;
        // The stored place is too old for the server: start again from a full rebuild.
        await state.deleteOne({ _id: streamStateId as never });
      } finally {
        await stream.close();
      }
    }
  }

  return { rebuild, reconcile, embed, follow } satisfies Indexer;
}

/** Refuses a client that is not authenticated as the indexer user of `database`. */
function assertIndexerClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== indexerUser || credentials.source !== database) {
    throw new Error("The indexer must connect as the indexer user of its database.");
  }
}

/** The only settings the indexer's commands use, and the file each is read from when unset. */
const commandKeys = { MONGODB_DATABASE: ".env.local", MONGODB_INDEXER_URL: ".env.data" } as const;

/**
 * Reads exactly the indexer's two settings: from the process environment when set, else from
 * .env.local (the database name) or .env.data (the indexer's URL). The files are parsed here
 * rather than loaded, so the other passwords in them never enter the process.
 */
export function indexerEnvironment(
  directory: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): Record<keyof typeof commandKeys, string | undefined> {
  const settings = {} as Record<keyof typeof commandKeys, string | undefined>;
  for (const [key, file] of Object.entries(commandKeys) as [keyof typeof commandKeys, string][]) {
    const path = join(directory, file);
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    const matches = [...text.matchAll(new RegExp(`^\\s*(?:export\\s+)?${key}=(.*)$`, "gm"))];
    if (matches.length > 1) throw new Error(`${key} appears more than once in ${file}.`);
    const raw = matches[0]?.[1]?.trim();
    const quoted = raw ? /^(["'])(.*)\1$/.exec(raw) : null;
    settings[key] = env[key] || (quoted ? quoted[2] : raw) || undefined;
  }
  return settings;
}

/** The indexer for the configured database, connected as the indexer user, and its client. */
export function indexerFromEnv(
  env: Record<string, string | undefined> = indexerEnvironment(),
  embedder?: Embedder,
): {
  indexer: Indexer;
  client: MongoClient;
} {
  if (!env.MONGODB_INDEXER_URL) throw new Error("MONGODB_INDEXER_URL must be set.");
  const { url, database } = readDataConfig({
    MONGODB_URL: env.MONGODB_INDEXER_URL,
    MONGODB_DATABASE: env.MONGODB_DATABASE,
  });
  const client = createMongoClient(url);
  return { indexer: createIndexer({ client, database, embedder }), client };
}

const reportFailure: FailureHandler = ({ kind, sourceId }, error) =>
  console.error(
    `Could not rebuild ${kind} ${String(sourceId)}: ` +
      `${error instanceof Error ? error.message : "unknown error"}; its chunks were removed ` +
      "and the next reconcile tries it again.",
  );

const reportEmbedFailure: EmbedFailureHandler = (sourceIds, error) =>
  console.error(
    `Could not embed chunks of ${sourceIds.map(String).join(", ")}: ` +
      `${error instanceof Error ? error.message : "unknown error"}; they stay searchable by ` +
      "keyword and the next reconcile tries them again.",
  );

const reconciledLine = ({ sources, removed, failed, unreadable }: ReconcileResult) =>
  `Reconciled ${sources} sources (${failed} could not be built, ${unreadable} could not be ` +
  "read yet and are tried again next time); " +
  `removed the chunks of ${removed} missing ones.`;

/**
 * The commands: `npm run indexer` follows the outbox until Ctrl-C or SIGTERM, and
 * `npm run index:reconcile [-- --force]` rebuilds everything once. Nothing secret is printed.
 */
async function main(args: string[]): Promise<void> {
  const [command, ...options] = args;
  if (command !== "follow" && command !== "reconcile") {
    throw new Error("Usage: indexer.ts follow | reconcile [--force]");
  }
  // The local model when EMBEDDING_MODEL_DIR names its files; without it, chunks stay keyword-only.
  const modelDirectory = process.env.EMBEDDING_MODEL_DIR;
  const embedder = modelDirectory ? await loadLocalEmbedder(modelDirectory) : undefined;
  if (!embedder) console.log("EMBEDDING_MODEL_DIR is not set: chunks are not embedded.");
  const { indexer, client } = indexerFromEnv(indexerEnvironment(), embedder);
  try {
    if (command === "reconcile") {
      const result = await indexer.reconcile({
        force: options.includes("--force"),
        onFailure: reportFailure,
        onEmbedFailure: reportEmbedFailure,
      });
      console.log(reconciledLine(result));
      if (result.failed > 0) process.exitCode = 1;
      return;
    }
    const controller = new AbortController();
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => controller.abort());
    }
    console.log("Indexer running; press Ctrl-C to stop.");
    await indexer.follow({
      signal: controller.signal,
      onFailure: reportFailure,
      onEmbedFailure: reportEmbedFailure,
      onReconciled: (result) => console.log(reconciledLine(result)),
      onReconcileFailure: (error) =>
        console.error(
          `Reconcile failed: ${error instanceof Error ? error.message : "unknown error"}; ` +
            "it runs again at the next interval.",
        ),
    });
    console.log("Indexer stopped.");
  } finally {
    await client.close();
  }
}

const isEntryPoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`Indexer stopped: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 1;
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
