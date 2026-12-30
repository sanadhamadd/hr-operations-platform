import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MongoBulkWriteError,
  Timestamp,
  type ChangeStream,
  type Db,
  type Document,
  type MongoClient,
  type ResumeToken,
} from "mongodb";

import { collections } from "../collections";
import { readDataConfig } from "../config";
import { createMongoClient, errorCodes, isServerError } from "../connection";
import { notifierOutboxes, type notificationKinds } from "../migrations/0027-notifications";

/*
 * The notifier, and the only module that reads MONGODB_NOTIFIER_URL. It follows the outboxes and
 * turns each event into notices for the people a rule names. A notice's _id is a hash of what it
 * is about and who it is for, so making it again is refused: a crash, a replay or a second worker
 * repeats only inserts the database turns away, and the effect is exactly once.
 *
 * Its place in each outbox is stored after the event's notices, never before, so a stop or crash
 * repeats at most one event. passedAt is the cluster time of the last event it processed, never a
 * clock's, and maxEventAt the newest event time it has seen.
 *
 * Starting, per outbox:
 * - a stored token: resume after it;
 * - no token: follow from startAt, the cluster time noted before following or replaying, unless
 *   passedAt is missing or before it, which means a replay did not end: replay again;
 * - a place the server no longer holds: replay the whole outbox, then follow from a time noted
 *   before the replay;
 * - no state and an empty outbox: note the time, store it, follow from it;
 * - no state and events: refuse, unless told --from-now (as an empty outbox) or --replay.
 */

export const notifierUser = "hr-notifier";

export type Outbox = (typeof notifierOutboxes)[number];
export type NoticeKind = (typeof notificationKinds)[number];
export type StartMode = "default" | "from-now" | "replay";

/** One notice a rule asks for: who, what kind, what it names, and the key it is made once for. */
export type WantedNotice = {
  recipientId: string;
  kind: NoticeKind;
  ref: { type: "request" | "faq" | "suggestion"; id: unknown };
  /** The source event's id, or for question.answered the FAQ's, so one person hears once. */
  key: string;
};

/** Works out an event's notices from current data. */
export type Rule = (event: Document, db: Db) => Promise<WantedNotice[]>;

export type NotifierHooks = {
  /** After an event's notices are inserted, before its place is stored. */
  afterInserts?: (outbox: Outbox, event: Document) => Promise<void>;
  /** After a first start has stored its time, before it follows. */
  beforeFollow?: (outbox: Outbox) => Promise<void>;
  /** During a replay, after each replayed event. */
  duringReplay?: (outbox: Outbox, event: Document) => Promise<void>;
  /** After a stream is opened, before it is read; an error thrown here is the stream's. */
  afterWatch?: (outbox: Outbox) => Promise<void>;
};

export const missingStateMessage = "Notifier state is missing: start with --from-now or --replay.";
/**
 * Following with no rule would move the place past real events whose notices would then never be
 * made, so the notifier refuses instead, and stores nothing.
 */
export const noRulesMessage = "The notifier has no recipient rules: it does not start.";

/** How long one wait for new events lasts, so a stop is noticed promptly. */
const followWaitMs = 500;
/** A notice lasts this long after its event. */
const noticeDays = 90;
const dayMs = 86_400_000;
/** The server no longer holds the place asked for (ChangeStreamHistoryLost). */
const historyLost = 286;

export class MissingStateError extends Error {
  constructor() {
    super(missingStateMessage);
    this.name = "MissingStateError";
  }
}

export class NoRulesError extends Error {
  constructor() {
    super(noRulesMessage);
    this.name = "NoRulesError";
  }
}

/** A notice's _id: a hash of its key and its recipient. */
export function noticeId(key: string, recipientId: string): string {
  return createHash("sha256").update(`${key}\n${recipientId}`).digest("hex");
}

/** A cluster time as a date, to the second. */
const dateOf = (time: Timestamp) => new Date(time.high * 1000);
/**
 * A stored date as a cluster time, from the start of its second: a restart repeats the rest of that
 * second, which the notice ids absorb, and never skips an event.
 */
const timeOf = (date: Date) => new Timestamp({ t: Math.floor(date.getTime() / 1000), i: 0 });

type State = {
  resumeToken: ResumeToken | null;
  startAt?: Date;
  passedAt?: Date;
  maxEventAt?: Date;
};

/** No token, and passedAt missing or before startAt: a replay began and did not end. */
const replayUnfinished = (state: State) =>
  !state.resumeToken && (!state.passedAt || (state.startAt && state.passedAt < state.startAt));

/**
 * Whether an insert's failure is only notices that already exist: at least one write error, every
 * one a duplicate key, and no write-concern error. The driver reports a write-concern failure in
 * the result, not on the error, and with no write errors when it is alone; a notice it covers may
 * be rolled back, so the event must not be passed.
 */
export function onlyRepeats(error: unknown): boolean {
  if (!(error instanceof MongoBulkWriteError)) return false;
  const refused = error.writeErrors;
  const errors = Array.isArray(refused) ? refused : refused ? [refused] : [];
  const concern = (
    error.result as { getWriteConcernError?: () => unknown } | undefined
  )?.getWriteConcernError?.();
  return (
    errors.length > 0 && errors.every((one) => one.code === errorCodes.duplicateKey) && !concern
  );
}

export function createNotifier({
  client,
  database,
  rules,
  hooks = {},
  now = () => new Date(),
}: {
  client: MongoClient;
  database: string;
  rules: Partial<Record<Outbox, Rule>>;
  hooks?: NotifierHooks;
  now?: () => Date;
}) {
  assertNotifierClient(client, database);
  const db: Db = client.db(database);
  const state = db.collection<Document>(collections.notifierState);
  const notices = db.collection<Document>(collections.notifications);
  const outboxes = notifierOutboxes.filter((outbox) => rules[outbox]);

  /**
   * Just after the cluster's latest write. One insert of many documents shares a single time, so
   * following from that time itself would bring back writes made before it was noted.
   */
  async function clusterTime(): Promise<Timestamp> {
    const last = (await db.command({ ping: 1 })).operationTime as Timestamp;
    return new Timestamp({ t: last.high, i: last.low + 1 });
  }

  async function storedState(outbox: Outbox): Promise<State | null> {
    return (await state.findOne({ _id: outbox as never })) as State | null;
  }

  async function store(outbox: Outbox, fields: Partial<State>): Promise<void> {
    await state.updateOne(
      { _id: outbox as never },
      { $set: { ...fields, checkedAt: now() } },
      { upsert: true },
    );
  }

  /** Inserts an event's notices; only a duplicate key means one was made already. */
  async function process(outbox: Outbox, event: Document): Promise<void> {
    const wanted = await rules[outbox]!(event, db);
    if (wanted.length === 0) return;
    const expiresAt = new Date((event.at as Date).getTime() + noticeDays * dayMs);
    const createdAt = now();
    const documents = wanted.map(({ recipientId, kind, ref, key }) => ({
      _id: noticeId(key, recipientId),
      recipientId,
      kind,
      ref,
      createdAt,
      expiresAt,
    }));
    try {
      await notices.insertMany(documents as never[], { ordered: false });
    } catch (error) {
      if (!onlyRepeats(error)) throw error;
    }
  }

  function watch(
    outbox: Outbox,
    from: { resumeAfter: ResumeToken } | { startAtOperationTime: Timestamp },
  ) {
    return db
      .collection(outbox)
      .watch([{ $match: { operationType: "insert" } }], { ...from, maxAwaitTimeMS: followWaitMs });
  }

  /** Every retained event of the outbox, oldest first, without moving the place. */
  async function replay(outbox: Outbox): Promise<void> {
    for await (const event of db.collection(outbox).find({}, { sort: { _id: 1 } })) {
      await process(outbox, event);
      await hooks.duringReplay?.(outbox, event);
    }
  }

  /** Where to follow from, after any first start or replay the stored state calls for. */
  async function startingPoint(
    outbox: Outbox,
    mode: StartMode,
    historyGone: boolean,
  ): Promise<{ resumeAfter: ResumeToken } | { startAtOperationTime: Timestamp }> {
    const stored = await storedState(outbox);
    if (stored && historyGone) return replayThenFollow(outbox);
    if (stored?.resumeToken) return { resumeAfter: stored.resumeToken };
    if (stored?.startAt && !replayUnfinished(stored)) {
      return { startAtOperationTime: timeOf(stored.startAt) };
    }
    // A replay that did not end, or a state with nowhere to start from: replay again.
    if (stored) return replayThenFollow(outbox);
    const empty = (await db.collection(outbox).findOne({}, { projection: { _id: 1 } })) === null;
    if (!empty && mode === "default") throw new MissingStateError();
    if (!empty && mode === "replay") return replayThenFollow(outbox);
    // A first run, or --from-now: the noted time is stored before following, so a crash in between
    // restarts from it.
    const since = await clusterTime();
    await store(outbox, { resumeToken: null, startAt: dateOf(since), passedAt: dateOf(since) });
    await hooks.beforeFollow?.(outbox);
    return { startAtOperationTime: since };
  }

  /**
   * The time is noted and stored as startAt first, so an event committed during the replay is
   * still in the stream. passedAt keeps its old value, or stays absent, until the replay ends, so
   * a restart after a crash in the middle sees an unfinished replay and replays again.
   */
  async function replayThenFollow(outbox: Outbox) {
    const since = await clusterTime();
    await store(outbox, { resumeToken: null, startAt: dateOf(since) });
    await replay(outbox);
    await store(outbox, { passedAt: dateOf(since) });
    return { startAtOperationTime: since };
  }

  async function drain(
    outbox: Outbox,
    stream: ChangeStream,
    signal: AbortSignal,
    onIdle?: () => void,
  ) {
    let maxEventAt = (await storedState(outbox))?.maxEventAt;
    while (!signal.aborted) {
      const change = (await stream.tryNext()) as {
        _id: ResumeToken;
        clusterTime: Timestamp;
        fullDocument: Document;
      } | null;
      if (!change) {
        onIdle?.();
        continue;
      }
      const event = change.fullDocument;
      await process(outbox, event);
      await hooks.afterInserts?.(outbox, event);
      // After the inserts, never before: a crash in between repeats them, and the ids absorb that.
      const at = event.at instanceof Date ? event.at : undefined;
      if (at && (!maxEventAt || at > maxEventAt)) maxEventAt = at;
      await store(outbox, {
        resumeToken: change._id,
        passedAt: dateOf(change.clusterTime),
        ...(maxEventAt ? { maxEventAt } : {}),
      });
    }
  }

  async function followOne(
    outbox: Outbox,
    mode: StartMode,
    signal: AbortSignal,
    onIdle?: () => void,
  ) {
    let historyGone = false;
    while (!signal.aborted) {
      const stream = watch(outbox, await startingPoint(outbox, mode, historyGone));
      historyGone = false;
      try {
        await hooks.afterWatch?.(outbox);
        await drain(outbox, stream, signal, onIdle);
      } catch (error) {
        if (!isServerError(error, historyLost)) throw error;
        // The server no longer holds the place. Only the token is cleared: the document stays, so
        // the next start is not a first run, and passedAt stays until the replay ends. A crash
        // before the replay stores its startAt meets the same loss on restart and replays then.
        await state.updateOne({ _id: outbox as never }, { $set: { resumeToken: null } });
        historyGone = true;
      } finally {
        await stream.close();
      }
    }
  }

  /**
   * Follows every outbox that has a rule until `signal` aborts. A missing state refuses before any
   * outbox is followed, so nothing starts half-way.
   */
  async function follow({
    signal,
    mode = "default",
    onIdle,
  }: {
    signal: AbortSignal;
    mode?: StartMode;
    onIdle?: (outbox: Outbox) => void;
  }): Promise<void> {
    if (outboxes.length === 0) throw new NoRulesError();
    if (mode === "default") {
      for (const outbox of outboxes) {
        const stored = await storedState(outbox);
        const empty =
          (await db.collection(outbox).findOne({}, { projection: { _id: 1 } })) === null;
        if (!stored && !empty) throw new MissingStateError();
      }
    }
    // One outbox's failure stops the others, so the command exits and a restart resumes them all.
    const stopAll = new AbortController();
    const forward = () => stopAll.abort();
    signal.addEventListener("abort", forward, { once: true });
    // A stop that came before the listener, during the checks above, would otherwise be lost.
    if (signal.aborted) forward();
    try {
      const results = await Promise.allSettled(
        outboxes.map((outbox) =>
          followOne(outbox, mode, stopAll.signal, () => onIdle?.(outbox)).catch((error) => {
            stopAll.abort();
            throw error;
          }),
        ),
      );
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw (failed as PromiseRejectedResult).reason;
    } finally {
      signal.removeEventListener("abort", forward);
    }
  }

  return { follow, process, replay };
}

export type Notifier = ReturnType<typeof createNotifier>;

/** Refuses a client that is not authenticated as the notifier user of `database`. */
function assertNotifierClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== notifierUser || credentials.source !== database) {
    throw new Error("The notifier must connect as the notifier user of its database.");
  }
}

/** The only settings the notifier uses, and the file each is read from when unset. */
const commandKeys = { MONGODB_DATABASE: ".env.local", MONGODB_NOTIFIER_URL: ".env.data" } as const;

/**
 * Reads exactly the notifier's two settings, from the process environment when set, else parsed
 * from their files, so the other passwords in them never enter the process.
 */
export function notifierEnvironment(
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

/** The start mode a command line asks for. */
export function startModeOf(args: string[]): StartMode {
  if (args.includes("--replay") && args.includes("--from-now")) {
    throw new Error("Give --from-now or --replay, not both.");
  }
  return args.includes("--replay")
    ? "replay"
    : args.includes("--from-now")
      ? "from-now"
      : "default";
}

async function main(args: string[]): Promise<void> {
  const env = notifierEnvironment();
  if (!env.MONGODB_NOTIFIER_URL) throw new Error("MONGODB_NOTIFIER_URL must be set.");
  const { url, database } = readDataConfig({
    MONGODB_URL: env.MONGODB_NOTIFIER_URL,
    MONGODB_DATABASE: env.MONGODB_DATABASE,
  });
  const mode = startModeOf(args);
  const client = createMongoClient(url);
  const controller = new AbortController();
  // A stop closes the streams after the current event; its place is already stored.
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  try {
    // The recipient rules come with a later change; until then this refuses to start.
    const notifier = createNotifier({ client, database, rules: {} });
    console.log("notifier: following");
    await notifier.follow({ signal: controller.signal, mode });
    console.log("notifier: stopped");
  } finally {
    await client.close();
  }
}

const isEntryPoint = process.argv[1] === fileURLToPath(import.meta.url);
if (isEntryPoint) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "notifier: failed");
    process.exitCode = 1;
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
