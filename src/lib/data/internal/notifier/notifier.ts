import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MongoBulkWriteError,
  ObjectId,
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
import { noticeRules } from "./recipients";
import {
  type deadLetterErrors,
  notifierOutboxes,
  type notificationKinds,
} from "../migrations/0027-notifications";

/*
 * The notifier, and the only module that reads MONGODB_NOTIFIER_URL. It follows the outboxes and
 * turns each event into notices for the people a rule names. A notice's _id is a hash of what it
 * is about and who it is for, so making it again is refused: a crash, a replay or a second worker
 * repeats only inserts the database turns away, and the effect is exactly once.
 *
 * Its place in each outbox is stored after the event's notices, never before, so a stop or crash
 * repeats at most one event. passedAt is the cluster time of the last event it processed, never a
 * clock's, and maxEventAt the newest event time it has seen. A quiet outbox's place is stored
 * again at most hourly: the stream's token after a wait that brought nothing, and as passedAt the
 * cluster time noted before that wait. So a healthy worker over a quiet outbox never looks like a
 * gap, and its token stays within the server's history.
 *
 * Starting, per outbox:
 * - a stored token: resume after it;
 * - no token: follow from startAt, the cluster time noted before following or replaying, unless
 *   passedAt is missing or before it, which means a replay did not end: replay again;
 * - a place the server no longer holds: replay the whole outbox, then follow from a time noted
 *   before the replay;
 * - no state and an empty outbox: note the time, store it, follow from it;
 * - no state and events: refuse, unless told --from-now (as an empty outbox) or --replay.
 *
 * A failing event is sorted first. A passing failure (a lost connection, a timeout, a write
 * conflict, no primary) is retried, backing off, without moving on, so an outage delays notices
 * but never drops them. A lasting one (an unreadable event, an unknown kind, a refused notice) is
 * tried three times, then recorded as a dead letter and passed: for the whole event when its
 * recipients could not be worked out, else for each recipient whose notice failed, the others
 * being made. An event more than 30 days old makes no notice and is only counted.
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

export type DeadLetterError = (typeof deadLetterErrors)[number];

/** Thrown by a rule for an event of a kind it doesn't know. */
export class UnknownKindError extends Error {
  constructor() {
    super("unknown event kind");
    this.name = "UnknownKindError";
  }
}

/**
 * What the notifier has passed without a notice since it started, for its status line. Both count
 * readings, not events: an event read again, as one in a replay's margin is, counts again.
 */
export type NotifierStatus = { oldEvents: number; deadLetters: number };

export type NotifierHooks = {
  /** Before an event's rule runs; an error thrown here is the rule's, sorted like one. */
  beforeRule?: (outbox: Outbox, event: Document) => Promise<void>;
  /** After the rule, before the inserts; an error thrown here stops the notifier. */
  beforeInserts?: (outbox: Outbox, event: Document) => Promise<void>;
  /** After an event's notices are inserted, before its place is stored. */
  afterInserts?: (outbox: Outbox, event: Document) => Promise<void>;
  /** After a first start has stored its time, before it follows. */
  beforeFollow?: (outbox: Outbox) => Promise<void>;
  /** During a replay, after each replayed event. */
  duringReplay?: (outbox: Outbox, event: Document) => Promise<void>;
  /**
   * A test seam only, never set outside tests: ids a first start's check and a replay's scan leave
   * out, as if not yet visible, to test the margin for a write still in flight across the noted
   * time.
   */
  hiddenAtStart?: (outbox: Outbox) => Promise<unknown[]>;
  /** After a stream is opened, before it is read; an error thrown here is the stream's. */
  afterWatch?: (outbox: Outbox) => Promise<void>;
  /** When a quiet outbox's place is due: after the time is noted, before the wait. */
  beforeIdleWait?: (outbox: Outbox) => Promise<void>;
  /** After a quiet outbox's place is stored again. */
  afterIdleStore?: (outbox: Outbox) => Promise<void>;
  /** At the start of each step a passing failure may interrupt; an error thrown here is its. */
  beforeStep?: (
    step: "startingPoint" | "ping" | "tryNext" | "store" | "clearToken" | "close",
    outbox: Outbox,
  ) => Promise<void>;
};

export const missingStateMessage = "Notifier state is missing: start with --from-now or --replay.";
/**
 * An outbox without a rule would go unfollowed, or, followed, have its place moved past real
 * events whose notices would then never be made, so the notifier refuses instead, and stores
 * nothing.
 */
export const noRulesMessage =
  "The notifier needs a recipient rule for every outbox: it does not start.";

/** How long one wait for new events lasts, so a stop is noticed promptly. */
const followWaitMs = 500;
/** A notice lasts this long after its event, and a dead letter after it is written. */
const noticeDays = 90;
const dayMs = 86_400_000;
/** An event older than this when reached makes no notice. */
const oldEventDays = 30;
/** Tries at a lasting failure before it becomes a dead letter. */
const lastingTries = 3;
/** How often a quiet outbox's place is stored again, at most. */
export const idleStoreEveryMs = 3_600_000;
/**
 * How far before the noted time a default first start and a replay follow from. A write still in
 * flight when the time was noted can have an earlier cluster time and become visible only after
 * the check or the scan; following from a little earlier brings it, and any event that comes back
 * twice is absorbed by the notice ids. On a replica set younger than this, the stream's start is
 * before its history, so a first start meets a lost history and replays until the set is older.
 */
export const inFlightMarginMs = 10_000;
/** How often the worker checks in, and how often it runs the gap check. */
export const heartbeatEveryMs = 60_000;
/** An outbox retrying this long stops the check-ins, so the delay shows, until it recovers. */
export const delayedAfterMs = 5 * 60_000;
export const gapCheckEveryMs = dayMs;
/** Waits between tries at a passing failure: doubling from half a second, up to 30 seconds. */
const backoffMs = (attempt: number) => Math.min(30_000, 500 * 2 ** attempt);

/** Failures that pass on their own: connection errors by name, and server codes. */
const connectionErrors = new Set([
  "MongoNetworkError",
  "MongoNetworkTimeoutError",
  "MongoServerSelectionError",
  "MongoNotConnectedError",
  "MongoTopologyClosedError",
]);
const passingCodes = new Set([
  6, // HostUnreachable
  7, // HostNotFound
  50, // MaxTimeMSExpired
  89, // NetworkTimeout
  91, // ShutdownInProgress
  112, // WriteConflict
  189, // PrimarySteppedDown
  262, // ExceededTimeLimit
  9001, // SocketException
  10107, // NotWritablePrimary
  11600, // InterruptedAtShutdown
  11602, // InterruptedDueToReplStateChange
  13435, // NotPrimaryNoSecondaryOk
  13436, // NotPrimaryOrSecondary
]);

/** Whether a failure passes on its own, so the same event is tried again later. */
export function isPassing(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (connectionErrors.has(error.name)) return true;
  if (writeConcernFailed(error)) return true;
  const labelled = error as Error & { code?: unknown; hasErrorLabel?: (label: string) => boolean };
  if (
    labelled.hasErrorLabel?.("TransientTransactionError") ||
    labelled.hasErrorLabel?.("RetryableWriteError")
  ) {
    return true;
  }
  return typeof labelled.code === "number" && passingCodes.has(labelled.code);
}

/**
 * Whether an insert's failure carries a write-concern error, alone or with write errors. The
 * driver reports it in the result, not on the error; a notice it covers may be rolled back, so the
 * event is tried again and never passed.
 */
function writeConcernFailed(error: Error): boolean {
  if (!(error instanceof MongoBulkWriteError)) return false;
  // A plain call: a driver without it throws and stops the worker, rather than passing the event.
  const result = error.result as { getWriteConcernError: () => unknown };
  return Boolean(result.getWriteConcernError());
}

/** The line printed when a start flag is ignored because the outbox already has a saved place. */
export function ignoredFlagLine(mode: Exclude<StartMode, "default">, outbox: Outbox): string {
  return `notifier: --${mode} ignored for ${outbox}: a saved place exists`;
}

/** The line a replay of `outbox` starts with: the outbox's name only, nothing from an event. */
export function replayingLine(outbox: Outbox): string {
  return `notifier: replaying ${outbox}`;
}

/** Thrown out of a wait when the notifier is told to stop; it ends following, not as a failure. */
class Stopped extends Error {}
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
  checkedAt?: Date;
  startAt?: Date;
  passedAt?: Date;
  maxEventAt?: Date;
};

/** No token, and passedAt missing or before startAt: a replay began and did not end. */
const replayUnfinished = (state: State) =>
  !state.resumeToken && (!state.passedAt || (state.startAt && state.passedAt < state.startAt));

/**
 * Whether an outbox's events may have gone before the notifier passed them, at `at`: the retention
 * command removed events up to a time within a day of its place, or, for the question outbox,
 * whose events expire on their own after 90 days, its last check-in is older than that.
 */
export function gapSeen(
  outbox: Outbox,
  stored: { passedAt: Date; checkedAt?: Date },
  removedUpTo: Date | undefined,
  at: Date,
): boolean {
  const removedAhead =
    removedUpTo !== undefined && removedUpTo.getTime() > stored.passedAt.getTime() - dayMs;
  const away =
    outbox === "questionEvents" &&
    stored.checkedAt !== undefined &&
    at.getTime() - stored.checkedAt.getTime() > noticeDays * dayMs;
  return removedAhead || away;
}

export function createNotifier({
  client,
  database,
  rules,
  hooks = {},
  now = () => new Date(),
  retryDelayMs = backoffMs,
  onStatus,
  idleStoreMs = idleStoreEveryMs,
  checkInMs = heartbeatEveryMs,
  say = (line: string) => console.log(line),
}: {
  client: MongoClient;
  database: string;
  rules: Partial<Record<Outbox, Rule>>;
  hooks?: NotifierHooks;
  now?: () => Date;
  /** The wait before try `attempt` (from 0) at a passing failure. */
  retryDelayMs?: (attempt: number) => number;
  /** Told whenever an event is passed without its notices. */
  onStatus?: (status: NotifierStatus) => void;
  /** How long a quiet outbox goes before its place is stored again; tests shorten it. */
  idleStoreMs?: number;
  /** How often the worker checks in; tests shorten it. */
  checkInMs?: number;
  /** Where the worker's notes to the operator go; tests collect them. */
  say?: (line: string) => void;
}) {
  assertNotifierClient(client, database);
  const db: Db = client.db(database);
  const state = db.collection<Document>(collections.notifierState);
  const notices = db.collection<Document>(collections.notifications);
  const outboxes = notifierOutboxes.filter((outbox) => rules[outbox]);
  const status: NotifierStatus = { oldEvents: 0, deadLetters: 0 };
  // The stop of the current follow; a wait between tries ends when it aborts.
  let stopping: AbortSignal = new AbortController().signal;
  // A first start's noted time, per outbox, kept until it is stored: a retry after a failed store
  // follows from it, never from a later time, and doesn't take events since for a missing state.
  const firstNoted = new Map<Outbox, Timestamp>();
  // Each outbox meeting passing failures: since when, by the clock, and the tries so far.
  const retrying = new Map<Outbox, { since: number; attempt: number }>();

  /** Counts a passing failure of `outbox`; gives the try it backs off for, from 0. */
  function failedPassing(outbox: Outbox): number {
    const entry = retrying.get(outbox) ?? { since: now().getTime(), attempt: 0 };
    retrying.set(outbox, { ...entry, attempt: entry.attempt + 1 });
    return entry.attempt;
  }

  /** After a stored event or an empty wait: the outbox is moving again. */
  const recovered = (outbox: Outbox) => retrying.delete(outbox);

  /** Whether an outbox has been retrying long enough that the check-ins should stop. */
  const delayed = () =>
    [...retrying.values()].some(({ since }) => now().getTime() - since > delayedAfterMs);

  /**
   * Just after the cluster's latest write. One insert of many documents shares a single time, so
   * following from that time itself would bring back writes made before it was noted.
   */
  async function clusterTime(outbox: Outbox): Promise<Timestamp> {
    await hooks.beforeStep?.("ping", outbox);
    const last = (await db.command({ ping: 1 })).operationTime as Timestamp;
    return new Timestamp({ t: last.high, i: last.low + 1 });
  }

  /** `time` less the in-flight margin, from the start of its second. */
  const before = (time: Timestamp) =>
    new Timestamp({ t: Math.max(0, time.high - Math.ceil(inFlightMarginMs / 1000)), i: 0 });

  /** The filter a first start's check and a replay's scan use: everything, but for tests. */
  async function visible(outbox: Outbox): Promise<Document> {
    const hidden = (await hooks.hiddenAtStart?.(outbox)) ?? [];
    return hidden.length > 0 ? { _id: { $nin: hidden } } : {};
  }

  async function storedState(outbox: Outbox): Promise<State | null> {
    return (await state.findOne({ _id: outbox as never })) as State | null;
  }

  async function store(outbox: Outbox, fields: Partial<State>): Promise<void> {
    await hooks.beforeStep?.("store", outbox);
    await state.updateOne(
      { _id: outbox as never },
      { $set: { ...fields, checkedAt: now() } },
      { upsert: true },
    );
  }

  /** Waits, unless the notifier is told to stop first. */
  async function pause(ms: number): Promise<void> {
    if (stopping.aborted) throw new Stopped();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      stopping.addEventListener("abort", done, { once: true });
      function done() {
        clearTimeout(timer);
        stopping.removeEventListener("abort", done);
        resolve();
      }
    });
    if (stopping.aborted) throw new Stopped();
  }

  const isOld = (event: Document) =>
    event.at instanceof Date && now().getTime() - event.at.getTime() > oldEventDays * dayMs;

  /**
   * Makes an event's notices, or passes it: when it is over 30 days old, or once its lasting
   * failures are dead letters. A passing failure is tried again, backing off, until it succeeds or
   * the notifier stops.
   */
  async function handle(outbox: Outbox, event: Document): Promise<void> {
    if (isOld(event)) {
      status.oldEvents += 1;
      onStatus?.({ ...status });
      return;
    }
    for (;;) {
      try {
        await makeNotices(outbox, event);
        return;
      } catch (error) {
        if (!isPassing(error)) throw error;
        await pause(retryDelayMs(failedPassing(outbox)));
      }
    }
  }

  /**
   * One try at an event's notices. Lasting failures are retried here and then dead-lettered;
   * passing ones are thrown. Returns the ids of the dead letters it wrote.
   */
  async function makeNotices(outbox: Outbox, event: Document): Promise<string[]> {
    let wanted: WantedNotice[] | null = null;
    let eventError: DeadLetterError = "unreadable";
    for (let tries = 0; tries < lastingTries && wanted === null; tries += 1) {
      try {
        await hooks.beforeRule?.(outbox, event);
        wanted = await rules[outbox]!(event, db);
      } catch (error) {
        if (isPassing(error)) throw error;
        eventError = error instanceof UnknownKindError ? "unknown_kind" : "unreadable";
      }
    }
    if (wanted === null) return [await deadLetter(outbox, event, "event", eventError)];
    await hooks.beforeInserts?.(outbox, event);
    if (wanted.length === 0) return [];
    // Notices are dated by their event. One with no valid time can't be dated: it is as unreadable
    // as one its rule can't read, so it becomes a dead letter rather than stopping every start.
    const eventAt = event.at instanceof Date ? event.at.getTime() : Number.NaN;
    if (Number.isNaN(eventAt)) return [await deadLetter(outbox, event, "event", "unreadable")];
    const expiresAt = new Date(eventAt + noticeDays * dayMs);
    const createdAt = now();
    let pending: Document[] = wanted.map(({ recipientId, kind, ref, key }) => ({
      _id: noticeId(key, recipientId),
      recipientId,
      kind,
      ref,
      createdAt,
      expiresAt,
    }));
    for (let tries = 0; tries < lastingTries && pending.length > 0; tries += 1) {
      pending = await insertSome(pending);
    }
    const written: string[] = [];
    for (const notice of pending) {
      written.push(await deadLetter(outbox, event, String(notice._id), "refused"));
    }
    return written;
  }

  /**
   * Inserts notices; returns those refused for a lasting reason. A duplicate key means the notice
   * was made already; a passing failure is thrown, and the retry's duplicates absorb what this
   * insert made.
   */
  async function insertSome(documents: Document[]): Promise<Document[]> {
    try {
      await notices.insertMany(documents as never[], { ordered: false });
      return [];
    } catch (error) {
      if (!(error instanceof MongoBulkWriteError) || isPassing(error)) {
        if (isPassing(error)) throw error;
        return documents;
      }
      const raw = error.writeErrors;
      const failures = Array.isArray(raw) ? raw : [raw];
      if (failures.length === 0) return documents;
      const refused: Document[] = [];
      for (const failure of failures) {
        if (failure.code === errorCodes.duplicateKey) continue;
        if (passingCodes.has(failure.code)) throw error;
        refused.push(documents[failure.index]!);
      }
      return refused;
    }
  }

  /**
   * Records a lasting failure: for the whole event (`event`) or one recipient (its notice id, a
   * hash). A fixed word, never a message; the kind only when it fits a short word. Written again
   * after a failed redrive, it keeps its first time, so it still expires 90 days after that.
   */
  async function deadLetter(
    outbox: Outbox,
    event: Document,
    recipient: string,
    error: DeadLetterError,
  ): Promise<string> {
    const id = `dead:${outbox}:${String(event._id)}:${recipient}`;
    const at = now();
    const kind =
      typeof event.kind === "string" && /^[a-z_]{1,40}$/.test(event.kind) ? event.kind : undefined;
    await state.updateOne(
      { _id: id as never },
      {
        $set: { error, ...(kind ? { kind } : {}) },
        $setOnInsert: { outbox, at, expiresAt: new Date(at.getTime() + noticeDays * dayMs) },
        $unset: { redrivenAt: "" },
      },
      { upsert: true },
    );
    status.deadLetters += 1;
    onStatus?.({ ...status });
    return id;
  }

  /** Checks in: the web app shows notices as delayed when this is over five minutes old. */
  async function heartbeat(): Promise<void> {
    await state.updateOne(
      { _id: "heartbeat" as never },
      { $set: { checkedAt: now() } },
      { upsert: true },
    );
  }

  /**
   * Marks an outbox whose events may have gone before the notifier passed them: the retention
   * command removed events up to a time within a day of its place, or, for the question outbox,
   * whose events expire on their own after 90 days, its last check-in is older than that. A
   * removal outside the command leaves no mark and is not seen.
   */
  async function gapCheck(): Promise<void> {
    const at = now();
    for (const outbox of outboxes) {
      const stored = await storedState(outbox);
      if (!stored?.passedAt) continue;
      const retention = await db
        .collection<Document>(collections.retentionState)
        .findOne({ _id: outbox as never });
      const place = { passedAt: stored.passedAt, checkedAt: stored.checkedAt };
      if (gapSeen(outbox, place, retention?.removedUpTo as Date | undefined, at)) {
        await state.updateOne({ _id: outbox as never }, { $set: { gapSeenAt: at } });
      }
    }
  }

  /**
   * Tries every dead letter not yet redriven whose event still exists and is not over 30 days old,
   * through the event's rule as it is now. Each letter whose notice is now made is marked
   * redriven, and so is one whose recipient the rule no longer names (one who left, say), since
   * nobody is owed that notice any more; one that fails again stays. A passing failure is thrown, so the command can be run
   * again.
   */
  async function redrive(): Promise<{ redriven: number; left: number }> {
    if (outboxes.length < notifierOutboxes.length) throw new NoRulesError();
    const letters = await state
      .find({ _id: { $regex: "^dead:" } as never, redrivenAt: { $exists: false } })
      .toArray();
    const byEvent = new Map<string, Document[]>();
    for (const letter of letters) {
      const [, outbox, eventId] = String(letter._id).split(":");
      const group = byEvent.get(`${outbox}:${eventId}`) ?? [];
      group.push(letter);
      byEvent.set(`${outbox}:${eventId}`, group);
    }
    let redriven = 0;
    let left = 0;
    for (const [key, group] of byEvent) {
      const [outbox, eventId] = key.split(":") as [Outbox, string];
      const event = outboxes.includes(outbox)
        ? await db.collection(outbox).findOne({ _id: new ObjectId(eventId) as never })
        : null;
      if (!event || isOld(event)) {
        left += group.length;
        continue;
      }
      const failed = new Set(await makeNotices(outbox, event));
      const done = group.filter((letter) => !failed.has(String(letter._id)));
      if (done.length > 0) {
        await state.updateMany(
          { _id: { $in: done.map((letter) => letter._id) } },
          { $set: { redrivenAt: now() } },
        );
      }
      redriven += done.length;
      left += group.length - done.length;
    }
    return { redriven, left };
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
    const filter = await visible(outbox);
    for await (const event of db.collection(outbox).find(filter, { sort: { _id: 1 } })) {
      // A stop between events ends the replay before passedAt moves, so a restart replays again.
      if (stopping.aborted) throw new Stopped();
      await handle(outbox, event);
      recovered(outbox);
      await hooks.duringReplay?.(outbox, event);
    }
  }

  /** Outboxes already told that their start flag was ignored, so a retry does not repeat it. */
  const flagNoted = new Set<Outbox>();
  /** Outboxes whose replay has been announced and not yet ended, so a retry does not repeat it. */
  const replayNoted = new Set<Outbox>();

  /** Where to follow from, after any first start or replay the stored state calls for. */
  async function startingPoint(
    outbox: Outbox,
    mode: StartMode,
    historyGone: boolean,
  ): Promise<{ resumeAfter: ResumeToken } | { startAtOperationTime: Timestamp }> {
    await hooks.beforeStep?.("startingPoint", outbox);
    const stored = await storedState(outbox);
    if (stored && mode !== "default" && !flagNoted.has(outbox)) {
      flagNoted.add(outbox);
      say(ignoredFlagLine(mode, outbox));
    }
    if (stored && historyGone) return replayThenFollow(outbox);
    if (stored?.resumeToken) return { resumeAfter: stored.resumeToken };
    if (stored?.startAt && !replayUnfinished(stored)) {
      return { startAtOperationTime: timeOf(stored.startAt) };
    }
    // A replay that did not end, or a state with nowhere to start from: replay again.
    if (stored) return replayThenFollow(outbox);
    // The time is noted before the outbox is checked: an event committed before the ping is seen by
    // the check, which refuses or replays, and one committed after it has a later cluster time, so
    // the stream from the noted time brings it. Checking first would pass over one in between.
    const noted = firstNoted.get(outbox);
    const since = noted ?? (await clusterTime(outbox));
    if (!noted) {
      const filter = await visible(outbox);
      const empty =
        (await db.collection(outbox).findOne(filter, { projection: { _id: 1 } })) === null;
      if (!empty && mode === "default") throw new MissingStateError();
      if (!empty && mode === "replay") return replayThenFollow(outbox);
    }
    // A first run, or --from-now: the time is stored before following, so a crash in between
    // restarts from it. A first run on an empty outbox follows from the margin before it, as any
    // event there is new; --from-now keeps the exact time, as one there would be old.
    firstNoted.set(outbox, since);
    const from = mode === "from-now" ? since : before(since);
    await store(outbox, { resumeToken: null, startAt: dateOf(from), passedAt: dateOf(from) });
    firstNoted.delete(outbox);
    await hooks.beforeFollow?.(outbox);
    return { startAtOperationTime: from };
  }

  /**
   * The time is noted and stored as startAt first, so an event committed during the replay is
   * still in the stream. passedAt keeps its old value, or stays absent, until the replay ends, so
   * a restart after a crash in the middle sees an unfinished replay and replays again. Each replay
   * is announced once, with the outbox's name; a retry of the same replay is not announced again.
   */
  async function replayThenFollow(outbox: Outbox) {
    // From the margin before the noted time: a write in flight during the scan is then still in
    // the stream, and the events replayed twice are absorbed by the notice ids.
    if (!replayNoted.has(outbox)) {
      replayNoted.add(outbox);
      say(replayingLine(outbox));
    }
    const since = before(await clusterTime(outbox));
    await store(outbox, { resumeToken: null, startAt: dateOf(since) });
    await replay(outbox);
    await store(outbox, { passedAt: dateOf(since) });
    replayNoted.delete(outbox);
    return { startAtOperationTime: since };
  }

  async function drain(
    outbox: Outbox,
    stream: ChangeStream,
    signal: AbortSignal,
    onIdle?: () => void,
    onOpen?: () => void,
  ) {
    let maxEventAt = (await storedState(outbox))?.maxEventAt;
    let storedAt = now().getTime();
    while (!signal.aborted) {
      // A quiet outbox's place, when due: the time is noted before the wait, so any event the
      // wait doesn't bring was committed after it, and the stream's token after an empty wait
      // still comes before that event. A restart from them can't pass it.
      const noted = now().getTime() - storedAt >= idleStoreMs ? await clusterTime(outbox) : null;
      if (noted) await hooks.beforeIdleWait?.(outbox);
      await hooks.beforeStep?.("tryNext", outbox);
      const change = (await stream.tryNext()) as {
        _id: ResumeToken;
        clusterTime: Timestamp;
        fullDocument: Document;
      } | null;
      // The stream answered, so the place it was opened from is held and stored.
      onOpen?.();
      if (!change) {
        if (noted && stream.resumeToken) {
          await store(outbox, { resumeToken: stream.resumeToken, passedAt: dateOf(noted) });
          storedAt = now().getTime();
          await hooks.afterIdleStore?.(outbox);
        }
        recovered(outbox);
        onIdle?.();
        continue;
      }
      const event = change.fullDocument;
      await handle(outbox, event);
      await hooks.afterInserts?.(outbox, event);
      // After the inserts, never before: a crash in between repeats them, and the ids absorb that.
      const at = event.at instanceof Date ? event.at : undefined;
      if (at && (!maxEventAt || at > maxEventAt)) maxEventAt = at;
      await store(outbox, {
        resumeToken: change._id,
        passedAt: dateOf(change.clusterTime),
        ...(maxEventAt ? { maxEventAt } : {}),
      });
      storedAt = now().getTime();
      recovered(outbox);
    }
  }

  /**
   * Follows one outbox until `signal` aborts. A passing failure anywhere in it, in finding where to
   * start, a ping, a wait or a store, closes the stream, backs off as an event's does, and resumes
   * from the stored place, so an outage only delays notices. A lasting failure stops the notifier.
   */
  async function followOne(
    outbox: Outbox,
    mode: StartMode,
    signal: AbortSignal,
    onIdle?: () => void,
    onOpen?: () => void,
  ) {
    let historyGone = false;
    while (!signal.aborted) {
      let failure: unknown = null;
      let stream: ChangeStream | null = null;
      try {
        const from = await startingPoint(outbox, mode, historyGone);
        historyGone = false;
        stream = watch(outbox, from);
        await hooks.afterWatch?.(outbox);
        await drain(outbox, stream, signal, onIdle, onOpen);
      } catch (error) {
        failure = error;
      } finally {
        // The stream is abandoned either way: a close that fails in an outage must not replace the
        // failure, or end the notifier, on its way out.
        try {
          if (stream) {
            await hooks.beforeStep?.("close", outbox);
            await stream.close();
          }
        } catch {
          // Ignored, as above.
        }
      }
      if (failure === null) continue;
      // Stopped while backing off or replaying: the place was not stored, so a restart repeats it.
      if (failure instanceof Stopped) return;
      if (isServerError(failure, historyLost)) {
        // The server no longer holds the place. Only the token is cleared: the document stays, so
        // the next start is not a first run, and passedAt stays until the replay ends. A crash
        // before the replay stores its startAt meets the same loss on restart and replays then.
        // Should clearing fail, the replay still comes: historyGone is kept for the next try.
        historyGone = true;
        try {
          await hooks.beforeStep?.("clearToken", outbox);
          await state.updateOne({ _id: outbox as never }, { $set: { resumeToken: null } });
          continue;
        } catch (error) {
          failure = error;
        }
      }
      if (!isPassing(failure)) throw failure;
      try {
        await pause(retryDelayMs(failedPassing(outbox)));
      } catch (error) {
        if (error instanceof Stopped) return;
        throw error;
      }
    }
  }

  /**
   * Follows every outbox that has a rule until `signal` aborts. A missing state refuses before any
   * outbox is followed, so nothing starts half-way. `onFollowing` is told once, when every outbox's
   * stream has first answered: its starting point is stored by then, on any path, a replay ended,
   * and a lost place replayed, so every event committed after it makes its notices. An outbox still
   * retrying holds it back; a refused start, or a stop before then, never tells it, and a later
   * reconnect doesn't again.
   */
  async function follow({
    signal,
    mode = "default",
    onIdle,
    onFollowing,
  }: {
    signal: AbortSignal;
    mode?: StartMode;
    onIdle?: (outbox: Outbox) => void;
    onFollowing?: () => void;
  }): Promise<void> {
    if (outboxes.length < notifierOutboxes.length) throw new NoRulesError();
    if (mode === "default") {
      for (const outbox of outboxes) {
        const stored = await storedState(outbox);
        const empty =
          (await db
            .collection(outbox)
            .findOne(await visible(outbox), { projection: { _id: 1 } })) === null;
        if (!stored && !empty) throw new MissingStateError();
      }
    }
    // Before anything is stored, so the last check-in read is the one before this start.
    await gapCheck();
    await heartbeat();
    // One outbox's failure stops the others, so the command exits and a restart resumes them all.
    const stopAll = new AbortController();
    const forward = () => stopAll.abort();
    signal.addEventListener("abort", forward, { once: true });
    stopping = stopAll.signal;
    // A stop that came before the listener, during the checks above, would otherwise be lost.
    if (signal.aborted) forward();
    const open = new Set<Outbox>();
    const opened = (outbox: Outbox) => {
      if (open.size === outboxes.length || stopAll.signal.aborted) return;
      open.add(outbox);
      if (open.size === outboxes.length) onFollowing?.();
    };
    try {
      const results = await Promise.allSettled([
        ...outboxes.map((outbox) =>
          followOne(
            outbox,
            mode,
            stopAll.signal,
            () => onIdle?.(outbox),
            () => opened(outbox),
          ).catch((error) => {
            stopAll.abort();
            throw error;
          }),
        ),
        checkIn(stopAll),
      ]);
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw (failed as PromiseRejectedResult).reason;
    } finally {
      signal.removeEventListener("abort", forward);
    }
  }

  /** Checks in every minute and runs the gap check daily, until following stops. */
  async function checkIn(stopAll: AbortController): Promise<void> {
    let gapCheckedAt = Date.now();
    try {
      while (!stopAll.signal.aborted) {
        await pause(checkInMs);
        try {
          // An outbox retrying for minutes keeps the check-in from moving, so HR sees the delay.
          if (!delayed()) await heartbeat();
          if (Date.now() - gapCheckedAt >= gapCheckEveryMs) {
            await gapCheck();
            gapCheckedAt = Date.now();
          }
        } catch (error) {
          // A passing failure is tried at the next minute; anything else stops the notifier.
          if (!isPassing(error)) throw error;
        }
      }
    } catch (error) {
      if (error instanceof Stopped) return;
      stopAll.abort();
      throw error;
    }
  }

  return { follow, redrive, status: () => ({ ...status }) };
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
    const notifier = createNotifier({
      client,
      database,
      rules: noticeRules,
      onStatus: ({ oldEvents, deadLetters }) =>
        console.log(
          `notifier: ${oldEvents} events over 30 days old passed, ${deadLetters} dead letters written`,
        ),
    });
    if (args.includes("redrive")) {
      const { redriven, left } = await notifier.redrive();
      console.log(`notifier: ${redriven} dead letters redriven, ${left} left`);
      return;
    }
    await notifier.follow({
      signal: controller.signal,
      mode,
      onFollowing: () => console.log("notifier: following"),
    });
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
