import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ObjectId, type Db, type Document, type MongoClient } from "mongodb";

import { collections } from "./collections";
import {
  insecureProcessMessage,
  insecureTransportMessage,
  readDataConfig,
  type DataConfig,
} from "./config";
import { createMongoClient } from "./connection";
import { notifierOutboxes } from "./migrations/0027-notifications";

/*
 * The retention command, and the only module that reads MONGODB_RETENTION_URL. It dates the
 * answers and notes of ended requests so the TTL index removes them, removes leftover drafts, and
 * removes outbox events the notifier has passed or that are past their ceiling. It writes nothing
 * else: an answers or notes document gets only `expiresAt`, never a later date than the one
 * already there; drafts and outbox events are only removed; and retentionState gets only the
 * newest event time removed, never an earlier one. A dry run, the default, writes nothing.
 *
 * When a request ended comes from its decisions, which nothing updates once written, never from
 * requests.finalAt. The request's state is believed only when its decisions show the same ending;
 * one that disagrees is left alone, counted, and the command exits non-zero.
 */

/** The retention database user, as setup.ts creates it; a data test keeps the two equal. */
export const retentionUser = "hr-retention";

/** How long answers and notes are kept after a request ends (decision 6). */
export const retentionMonths = 12;

/**
 * The longest a read of the retention and reconcile commands may run. They run outside any
 * transaction, so no other deadline bounds them; a read that hits it fails the run, which writes
 * nothing more and can be run again.
 */
export const commandReadTimeLimitMs = 10_000;

/**
 * `at` plus the retention period, in UTC calendar months, at the same time of day. A day the later
 * month doesn't have becomes its last day, so 29 February is kept until 28 February, not 1 March.
 */
export function keptUntil(at: Date): Date {
  const until = new Date(at.getTime());
  until.setUTCDate(1);
  until.setUTCMonth(until.getUTCMonth() + retentionMonths);
  const lastDay = new Date(
    Date.UTC(until.getUTCFullYear(), until.getUTCMonth() + 1, 0),
  ).getUTCDate();
  until.setUTCDate(Math.min(at.getUTCDate(), lastDay));
  return until;
}

type Decision = { stepIndex: number; stepKind: string; outcome: string; at: Date };

/**
 * How a request on `chain` ended, from its decisions, or null when they don't show an ending. One
 * decision per step, in order and of the chain's kinds; every step but the last approved or
 * skipped. The last decision ends it: an approval of the last step approves it, a reject,
 * withdraw or close ends it with that outcome.
 */
export function endingOf(
  decisions: readonly Decision[],
  chain: readonly string[],
): { state: string; at: Date } | null {
  const ordered = [...decisions].sort((a, b) => a.stepIndex - b.stepIndex);
  const last = ordered.at(-1);
  if (!last || ordered.length > chain.length) return null;
  const inOrder = ordered.every(
    (decision, index) => decision.stepIndex === index && decision.stepKind === chain[index],
  );
  const movedOn = ordered
    .slice(0, -1)
    .every((decision) => decision.outcome === "approved" || decision.outcome === "skipped");
  if (!inOrder || !movedOn) return null;
  if (last.outcome === "approved") {
    return ordered.length === chain.length ? { state: "approved", at: last.at } : null;
  }
  if (["rejected", "withdrawn", "closed"].includes(last.outcome)) {
    return { state: last.outcome, at: last.at };
  }
  return null;
}

export type RetentionReport = {
  /** Answers and notes documents dated, or that would be in a dry run. */
  dated: number;
  /** Ended requests whose decisions don't show the same ending; left alone and reported. */
  disagreeing: number;
  /** Drafts removed: expired ones the TTL hasn't reached, and leavers'. */
  draftsRemoved: number;
  /** Outbox events removed: passed and past their period, or past their ceiling. */
  eventsRemoved: number;
  /** Outboxes whose notifier place is newer than its last check-in; only the ceiling applied. */
  refusedPlaces: number;
  /**
   * The database server's time couldn't be read, or was more than a minute from `now`: the run
   * did nothing, and every count is 0. Absent on a run that went ahead.
   */
  clockRefused?: true;
};

/**
 * A run's options. `serverTime` is a test seam only, never set outside tests: it stands for the
 * database server's clock in tests that pass a made-up `now`. The command's entry never sets it,
 * so a real run always compares `now` with the server's own time.
 */
export type RetentionOptions = {
  apply: boolean;
  now: Date;
  serverTime?: () => Promise<Date | null>;
};

const dayMs = 86_400_000;

/**
 * How long outbox events are kept, in days. The period rule removes an event older than both its
 * period and the notifier's place less a day (the day covers the 10 seconds an event's `at` may
 * precede its commit), so nothing goes before the notifier has passed it. Past the ceiling an
 * event goes whatever the notifier's state; the notifier's gap check then sees `removedUpTo` ahead
 * of its place and shows the banner. Question events also expire on their own at 90 days.
 */
export const outboxKeeping = {
  requestEvents: { periodDays: 90, ceilingDays: 365 },
  questionEvents: { periodDays: 14, ceilingDays: 90 },
  suggestionEvents: { periodDays: 90, ceilingDays: 365 },
} as const satisfies Record<(typeof notifierOutboxes)[number], object>;

/** A batch of requests read at once; the command pages through them by id. */
const pageSize = 500;

/**
 * One pass. `now` dates a leaver's ended requests; any other ended request is dated at its end
 * plus the period. A leaver is a person whose record has been anonymised (decision 6: answers
 * "are removed earlier when a leaver's record is anonymised"). A leaver's pending requests are
 * left alone until they end.
 *
 * Every step counts from `now`: a host clock ahead of the server's would date answers, remove
 * drafts and remove outbox events early, none of which can be undone. So the server's own time is
 * read first, and unless it is within a minute of `now`, either way, nothing is read or written at
 * all; the command exits non-zero, and a run once the clock is right does the whole job.
 */
export async function runRetention(
  db: Db,
  { apply, now, serverTime }: RetentionOptions,
): Promise<RetentionReport> {
  const report: RetentionReport = {
    dated: 0,
    disagreeing: 0,
    draftsRemoved: 0,
    eventsRemoved: 0,
    refusedPlaces: 0,
  };
  const serverNow = await (serverTime ? serverTime() : readServerTime(db));
  if (!serverNow || Math.abs(serverNow.getTime() - now.getTime()) > clockMarginMs) {
    report.clockRefused = true;
    return report;
  }
  const leavers = new Set(
    (
      await db
        .collection(collections.people)
        .find(
          { anonymisedAt: { $exists: true } },
          { projection: { _id: 1 }, maxTimeMS: commandReadTimeLimitMs },
        )
        .toArray()
    ).map((person) => String(person._id)),
  );

  let after: string | null = null;
  for (;;) {
    const page: Document[] = await db
      .collection(collections.requests)
      .find({ state: { $ne: "pending" }, ...(after ? { _id: { $gt: after } } : {}) } as Document, {
        projection: { _id: 1, state: 1, chain: 1, requesterPersonId: 1 },
        sort: { _id: 1 },
        // In id order, so a page stops after its last match; the state index would sort them all.
        hint: { _id: 1 },
        limit: pageSize,
        maxTimeMS: commandReadTimeLimitMs,
      })
      .toArray();
    if (page.length === 0) break;
    after = String(page.at(-1)!._id);

    for (const request of page) {
      const requestId = String(request._id);
      const decisions = await db
        .collection(collections.requestDecisions)
        .find(
          { requestId },
          {
            projection: { _id: 1, stepIndex: 1, stepKind: 1, outcome: 1, at: 1 },
            maxTimeMS: commandReadTimeLimitMs,
          },
        )
        .toArray();
      const ending = endingOf(
        decisions as unknown as Decision[],
        Array.isArray(request.chain) ? (request.chain as string[]) : [],
      );
      // The request's state is believed only when its decisions show the same ending.
      if (!ending || ending.state !== request.state) {
        report.disagreeing += 1;
        continue;
      }
      const target = leavers.has(String(request.requesterPersonId)) ? now : keptUntil(ending.at);
      // Only lowers a date or sets a missing one, so a run can never keep anything longer.
      const due = {
        $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: target } }],
      };
      const noteIds = decisions.map((decision) => decision._id);
      if (apply) {
        const answers = await db
          .collection(collections.requestAnswers)
          .updateOne({ _id: requestId as never, ...due }, { $set: { expiresAt: target } });
        const notes = await db
          .collection(collections.requestNotes)
          .updateMany({ _id: { $in: noteIds }, ...due }, { $set: { expiresAt: target } });
        report.dated += answers.modifiedCount + notes.modifiedCount;
      } else {
        report.dated +=
          (await db
            .collection(collections.requestAnswers)
            .countDocuments(
              { _id: requestId as never, ...due },
              { maxTimeMS: commandReadTimeLimitMs },
            )) +
          (await db
            .collection(collections.requestNotes)
            .countDocuments(
              { _id: { $in: noteIds }, ...due },
              { maxTimeMS: commandReadTimeLimitMs },
            ));
      }
    }
  }

  // Leftover drafts: past their expiry (the TTL runs about once a minute), or a leaver's.
  const leaverAccounts = (
    await db
      .collection(collections.memberships)
      .find(
        { personId: { $in: [...leavers].map((id) => new ObjectId(id)) } },
        { projection: { _id: 1 }, maxTimeMS: commandReadTimeLimitMs },
      )
      .toArray()
  ).map((membership) => membership._id);
  const leftover = {
    $or: [{ expiresAt: { $lte: now } }, { ownerId: { $in: leaverAccounts } }],
  };
  report.draftsRemoved = apply
    ? (await db.collection(collections.requestDrafts).deleteMany(leftover)).deletedCount
    : await db
        .collection(collections.requestDrafts)
        .countDocuments(leftover, { maxTimeMS: commandReadTimeLimitMs });

  await removePassedEvents(db, { apply, now }, report);
  return report;
}

/**
 * How far two clocks may differ before one is not believed: the cluster's ahead of the notifier
 * worker's, for a place; and the database server's from this host's, either way, for a run.
 */
export const clockMarginMs = 60_000;

/**
 * The database server's own time: an aggregation of one made-up document, which reads no
 * collection and so needs no grant, asking for the server's `$$NOW`. Null when the reply carries
 * no time. A failed read (a refused login, an outage) is thrown as it is: the run then stops
 * before doing anything, with the failure line that names it.
 */
export async function readServerTime(db: Db): Promise<Date | null> {
  const [reply] = await db
    .aggregate([{ $documents: [{}] }, { $replaceWith: { now: "$$NOW" } }], {
      maxTimeMS: commandReadTimeLimitMs,
    })
    .toArray();
  return reply?.now instanceof Date ? reply.now : null;
}

/**
 * The time before which an outbox's events go. A state without `passedAt` is no state (a first
 * replay that hasn't ended), and a `passedAt` more than a minute newer than the notifier's own
 * `checkedAt` can't be believed (a clock or a hand set it), so either leaves the ceiling alone; the
 * latter is counted and the command exits non-zero. The minute allows for the two clocks:
 * `passedAt` is the cluster's time, `checkedAt` the worker's.
 */
function removalCutoff(
  outbox: (typeof notifierOutboxes)[number],
  state: Document | undefined,
  now: Date,
  report: RetentionReport,
): Date {
  const { periodDays, ceilingDays } = outboxKeeping[outbox];
  const ceiling = now.getTime() - ceilingDays * dayMs;
  const passedAt = state?.passedAt instanceof Date ? state.passedAt : null;
  if (!passedAt) return new Date(ceiling);
  const checkedAt = state?.checkedAt instanceof Date ? state.checkedAt : null;
  if (!checkedAt || passedAt.getTime() > checkedAt.getTime() + clockMarginMs) {
    report.refusedPlaces += 1;
    return new Date(ceiling);
  }
  const passed = Math.min(now.getTime() - periodDays * dayMs, passedAt.getTime() - dayMs);
  return new Date(Math.max(ceiling, passed));
}

/**
 * Removes each outbox's events before its cutoff, oldest first, a page of ids at a time, so every
 * removal names at most a page of events. `removedUpTo` is raised to the page's newest time before
 * the page is removed: a run that stops between the two leaves it ahead, which can only show the
 * banner for nothing, never hide a gap.
 */
async function removePassedEvents(
  db: Db,
  { apply, now }: { apply: boolean; now: Date },
  report: RetentionReport,
): Promise<void> {
  const states = await db
    .collection(collections.notifierState)
    .find({ _id: { $in: [...notifierOutboxes] } } as Document, {
      projection: { _id: 1, passedAt: 1, checkedAt: 1 },
      maxTimeMS: commandReadTimeLimitMs,
    })
    .toArray();
  for (const outbox of notifierOutboxes) {
    const state = states.find((one) => String(one._id) === outbox);
    const before = { at: { $lt: removalCutoff(outbox, state, now, report) } };
    const events = db.collection(collections[outbox]);
    if (!apply) {
      report.eventsRemoved += await events.countDocuments(before, {
        hint: { at: 1 },
        maxTimeMS: commandReadTimeLimitMs,
      });
      continue;
    }
    for (;;) {
      const page = await events
        .find(before, {
          projection: { _id: 1, at: 1 },
          sort: { at: 1 },
          hint: { at: 1 },
          limit: pageSize,
          maxTimeMS: commandReadTimeLimitMs,
        })
        .toArray();
      if (page.length === 0) break;
      await db
        .collection(collections.retentionState)
        .updateOne(
          { _id: outbox as never },
          { $max: { removedUpTo: page.at(-1)!.at as Date } },
          { upsert: true },
        );
      const removed = await events.deleteMany({ _id: { $in: page.map((event) => event._id) } });
      report.eventsRemoved += removed.deletedCount;
    }
  }
}

/** Refuses a client that is not authenticated as the retention user of `database`. */
export function assertRetentionClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== retentionUser || credentials.source !== database) {
    throw new RetentionCommandError(
      "The retention command must connect as the retention user of its database.",
    );
  }
}

/** The command's only settings, and the file each is read from when unset, as the indexer does. */
const commandKeys = { MONGODB_DATABASE: ".env.local", MONGODB_RETENTION_URL: ".env.data" } as const;

export function retentionEnvironment(
  directory: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): Record<keyof typeof commandKeys, string | undefined> {
  const settings = {} as Record<keyof typeof commandKeys, string | undefined>;
  for (const [key, file] of Object.entries(commandKeys) as [keyof typeof commandKeys, string][]) {
    const path = join(directory, file);
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    const matches = [...text.matchAll(new RegExp(`^\\s*(?:export\\s+)?${key}=(.*)$`, "gm"))];
    if (matches.length > 1) {
      throw new RetentionCommandError(`${key} appears more than once in ${file}.`);
    }
    const raw = matches[0]?.[1]?.trim();
    const quoted = raw ? /^(["'])(.*)\1$/.exec(raw) : null;
    settings[key] = env[key] || (quoted ? quoted[2] : raw) || undefined;
  }
  return settings;
}

/**
 * The retention command's own refusals (usage, settings, the wrong user): fixed sentences, safe
 * to print as they are. Anything else is printed by its name alone.
 */
export class RetentionCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetentionCommandError";
  }
}

/** The one line a run prints: counts and fixed words, never a value from a document. */
export function retentionReportLine(report: RetentionReport, apply: boolean): string {
  return (
    `${apply ? "Dated" : "Would date"} ${report.dated} answer and note documents; ` +
    `${apply ? "removed" : "would remove"} ${report.draftsRemoved} leftover drafts; ` +
    `${apply ? "removed" : "would remove"} ${report.eventsRemoved} outbox events; ` +
    `${report.disagreeing} ended requests disagree with their decisions and were left alone; ` +
    `${report.refusedPlaces} notifier places are newer than its check-in and were not believed.`
  );
}

/** The one fixed line a run prints, in place of its report, when the clock check refused it. */
export const clockRefusedLine =
  "Retention did nothing: the database server's time couldn't be read, or differs from this " +
  "host's by more than a minute. Correct the clock and run it again.";

/**
 * The line a failed run prints. The command's own refusals are fixed sentences; any other error,
 * a driver's included, may carry a host or a connection string, so only its name is printed.
 */
export function retentionFailureLine(error: unknown): string {
  if (error instanceof RetentionCommandError) return `Retention stopped: ${error.message}`;
  const name = error instanceof Error ? error.name : "unknown error";
  return `Retention stopped (${name}). Check the database is running and the settings are right.`;
}

/**
 * One run over `database` with a client already made: checks the client, runs retention, prints
 * its line and returns whether the run found nothing wrong. The command's entry and the data
 * tests both use it, so the tests see exactly what a run prints.
 */
export async function runRetentionCommand(
  client: MongoClient,
  database: string,
  { apply, now, serverTime, print }: RetentionOptions & { print: (line: string) => void },
): Promise<boolean> {
  assertRetentionClient(client, database);
  const report = await runRetention(client.db(database), { apply, now, serverTime });
  if (report.clockRefused) {
    print(clockRefusedLine);
    return false;
  }
  print(retentionReportLine(report, apply));
  return report.disagreeing === 0 && report.refusedPlaces === 0;
}

/** The settings reader's own sentences: fixed, naming a setting and never its value. */
const settingsSentences: readonly string[] = [
  "MONGODB_URL and MONGODB_DATABASE must be set.",
  "MONGODB_URL must be a mongodb:// or mongodb+srv:// connection string.",
  "MONGODB_DATABASE must be 1 to 64 letters, digits, hyphens or underscores.",
  insecureTransportMessage,
  insecureProcessMessage,
];

/**
 * The connection settings from the command's two settings. A refusal in one of the reader's own
 * fixed sentences is passed on, naming the command's setting, so whoever runs it sees which one
 * to fix; any other error (a driver's parse error may quote the URL) is passed on as it is, and
 * printed by its name alone.
 */
export function retentionSettings(
  env: Record<keyof typeof commandKeys, string | undefined>,
): DataConfig {
  try {
    return readDataConfig({
      MONGODB_URL: env.MONGODB_RETENTION_URL,
      MONGODB_DATABASE: env.MONGODB_DATABASE,
    });
  } catch (error) {
    if (error instanceof Error && settingsSentences.includes(error.message)) {
      throw new RetentionCommandError(
        error.message.split("MONGODB_URL").join("MONGODB_RETENTION_URL"),
      );
    }
    throw error;
  }
}

/** `npm run data:retention [-- --apply]`: a dry run unless --apply. Nothing secret is printed. */
async function main(args: string[]): Promise<void> {
  const unknown = args.filter((arg) => arg !== "--apply");
  if (unknown.length > 0) throw new RetentionCommandError("Usage: retention.ts [--apply]");
  const apply = args.includes("--apply");
  const env = retentionEnvironment();
  if (!env.MONGODB_RETENTION_URL) {
    throw new RetentionCommandError("MONGODB_RETENTION_URL must be set.");
  }
  const { url, database } = retentionSettings(env);
  const client = createMongoClient(url);
  try {
    const clean = await runRetentionCommand(client, database, {
      apply,
      now: new Date(),
      print: (line) => console.log(line),
    });
    if (!clean) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

const isEntryPoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(retentionFailureLine(error));
    process.exitCode = 1;
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
