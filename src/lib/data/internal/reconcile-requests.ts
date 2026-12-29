import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { Db, Document, MongoClient } from "mongodb";

import { collections } from "./collections";
import { isValidDatabaseName } from "./config";
import { createUserClient } from "./connection";
import { commandReadTimeLimitMs, endingOf } from "./retention";
import { userNames } from "./setup";

/*
 * The reconciliation check: every request's state is backed by its decisions, and every decision
 * by its audit event. It reads and never writes. It runs as the migration user, which reads every
 * application collection, from the command line only, so no web or command role needs the audit
 * events; the data tests run it after each scenario.
 *
 * - A pending request has a decision for each step before its current one, each approved or
 *   skipped, and none at or after it.
 * - An ended request's decisions show the same ending as its state (see endingOf), and it has a
 *   finalAt.
 * - Each decision has its own audit event, by its decider, naming its step and outcome:
 *   requests.withdrawn for a withdraw, requests.closed for a close, requests.step_decided for the
 *   rest. One event backs one decision.
 * - The one decision with no decider, a manager step skipped at submit because the requester had
 *   no manager, is backed by the request's requests.submitted event, whose after says the request
 *   began at step 1. Nobody decided that skip, so no event names an actor for it.
 * - Every request has exactly one requests.submitted event.
 */

export type ReconcileProblem = { requestId: string; problem: string };

type Decision = {
  _id: unknown;
  stepIndex: number;
  stepKind: string;
  outcome: string;
  deciderId: string | null;
  at: Date;
};

const actionOf = (outcome: string) =>
  outcome === "withdrawn"
    ? "requests.withdrawn"
    : outcome === "closed"
      ? "requests.closed"
      : "requests.step_decided";

const endedStates = new Set(["approved", "rejected", "withdrawn", "closed"]);
const outcomes = new Set(["approved", "rejected", "skipped", "withdrawn", "closed"]);
/**
 * A stored state or outcome as a problem names it: one of the known words, else "unknown". A
 * problem line never carries text read from a document, whatever the document holds.
 */
const wordFor = (value: unknown, known: ReadonlySet<string>) =>
  typeof value === "string" && known.has(value) ? value : "unknown";
/** A decision's step as a problem names it: a small whole number, else "unknown". */
const stepOf = (decision: Decision) =>
  Number.isInteger(decision.stepIndex) && decision.stepIndex >= 0 && decision.stepIndex < 10
    ? String(decision.stepIndex)
    : "unknown";

/** The problems of one request, from its document, decisions and audit events. */
export function problemsOf(
  request: Document,
  decisions: readonly Decision[],
  audits: readonly Document[],
): string[] {
  const problems: string[] = [];
  const chain: string[] = Array.isArray(request.chain) ? (request.chain as string[]) : [];
  const ordered = [...decisions].sort((a, b) => a.stepIndex - b.stepIndex);

  if (request.state === "pending") {
    const step = Number(request.step);
    const before = ordered.every(
      (decision, index) =>
        decision.stepIndex === index &&
        decision.stepKind === chain[index] &&
        (decision.outcome === "approved" || decision.outcome === "skipped"),
    );
    if (!before || ordered.length !== step) {
      problems.push("its decisions don't lead to its current step");
    }
  } else {
    const ending = endingOf(ordered, chain);
    if (!ending || ending.state !== request.state) {
      problems.push(`its decisions don't show it ${wordFor(request.state, endedStates)}`);
    }
    if (!(request.finalAt instanceof Date)) problems.push("it has ended with no finalAt");
  }

  const submitted = audits.filter((audit) => audit.action === "requests.submitted");
  if (submitted.length !== 1) problems.push("it has no single requests.submitted event");

  const unused = audits.filter((audit) => audit.action !== "requests.submitted");
  for (const decision of ordered) {
    if (decision.deciderId === null) {
      const backed =
        decision.stepIndex === 0 &&
        decision.outcome === "skipped" &&
        submitted.length === 1 &&
        submitted[0]!.after?.step === 1;
      if (!backed) problems.push(`the skip of step ${stepOf(decision)} has no submit behind it`);
      continue;
    }
    const index = unused.findIndex(
      (audit) =>
        audit.action === actionOf(decision.outcome) &&
        audit.actor?.authUserId === decision.deciderId &&
        audit.before?.step === decision.stepIndex &&
        audit.after?.outcome === decision.outcome,
    );
    if (index < 0) {
      problems.push(
        `the ${wordFor(decision.outcome, outcomes)} decision of step ${stepOf(decision)} has no audit`,
      );
    } else {
      unused.splice(index, 1);
    }
  }
  return problems;
}

/** A batch of requests read at once; the check pages through them by id. */
const pageSize = 500;

/** Checks every request in `db`. An empty list means every one is backed. */
export async function reconcileRequests(db: Db): Promise<ReconcileProblem[]> {
  const problems: ReconcileProblem[] = [];
  let after: string | null = null;
  for (;;) {
    const page: Document[] = await db
      .collection(collections.requests)
      .find(after === null ? {} : ({ _id: { $gt: after } } as Document), {
        projection: { _id: 1, state: 1, step: 1, chain: 1, finalAt: 1 },
        sort: { _id: 1 },
        limit: pageSize,
        maxTimeMS: commandReadTimeLimitMs,
      })
      .toArray();
    if (page.length === 0) break;
    after = String(page.at(-1)!._id);
    for (const request of page) {
      const requestId = String(request._id);
      const decisions = (await db
        .collection(collections.requestDecisions)
        .find({ requestId }, { maxTimeMS: commandReadTimeLimitMs })
        .toArray()) as unknown as Decision[];
      const audits = await db
        .collection(collections.auditEvents)
        .find(
          { "target.type": "request", "target.id": requestId },
          { maxTimeMS: commandReadTimeLimitMs },
        )
        .toArray();
      for (const problem of problemsOf(request, decisions, audits)) {
        problems.push({ requestId, problem });
      }
    }
  }
  return problems;
}

/** Refuses a client that is not authenticated as the migration user of `database`. */
export function assertMigrationClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== userNames.admin || credentials.source !== database) {
    throw new ReconcileCommandError("The reconciliation check must connect as the migration user.");
  }
}

/** The check's only settings, and the file each is read from when unset. */
const commandKeys = {
  MONGODB_DATABASE: ".env.local",
  MONGODB_ADMIN_PASSWORD: ".env.data",
} as const;

/**
 * Reads exactly the check's two settings: from the process environment when set, else from the
 * files, which are parsed here rather than loaded, so the other passwords never enter the process.
 */
export function reconcileEnvironment(
  directory: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): Record<keyof typeof commandKeys, string | undefined> {
  const settings = {} as Record<keyof typeof commandKeys, string | undefined>;
  for (const [key, file] of Object.entries(commandKeys) as [keyof typeof commandKeys, string][]) {
    const path = join(directory, file);
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    const matches = [...text.matchAll(new RegExp(`^\\s*(?:export\\s+)?${key}=(.*)$`, "gm"))];
    if (matches.length > 1) {
      throw new ReconcileCommandError(`${key} appears more than once in ${file}.`);
    }
    const raw = matches[0]?.[1]?.trim();
    const quoted = raw ? /^(["'])(.*)\1$/.exec(raw) : null;
    settings[key] = env[key] || (quoted ? quoted[2] : raw) || undefined;
  }
  return settings;
}

/** The check's own refusals (usage, settings, the wrong user): fixed sentences, safe to print. */
export class ReconcileCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReconcileCommandError";
  }
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * A request id as a line prints it: an id shaped as requests are made, else "unknown id". The
 * check exists to find bad data, so a malformed id is never printed as it is.
 */
const idWord = (requestId: string) => (uuidPattern.test(requestId) ? requestId : "unknown id");

/** The most problems a run lists before its count. */
export const listedProblems = 50;

/**
 * The lines a run prints: each listed problem by request id, then the count or the all-clear.
 * Problems are fixed sentences with known words and step numbers, never a value from a request.
 */
export function reconcileLines(problems: readonly ReconcileProblem[]): string[] {
  return [
    ...problems
      .slice(0, listedProblems)
      .map(({ requestId, problem }) => `${idWord(requestId)}: ${problem}`),
    problems.length === 0
      ? "Every request is backed by its decisions and audit events."
      : `${problems.length} problems found.`,
  ];
}

/**
 * The line a failed run prints. The check's own refusals are fixed sentences; any other error, a
 * driver's included, may carry a host or a connection string, so only its name is printed.
 */
export function reconcileFailureLine(error: unknown): string {
  if (error instanceof ReconcileCommandError) return `Reconciliation stopped: ${error.message}`;
  const name = error instanceof Error ? error.name : "unknown error";
  return `Reconciliation stopped (${name}). Check the database is running and the settings are right.`;
}

/**
 * One check of `database` with a client already made: checks the client, prints the check's lines
 * and returns whether it found nothing wrong. The command's entry and the data tests both use it,
 * so the tests see exactly what a run prints.
 */
export async function runReconcileCommand(
  client: MongoClient,
  database: string,
  print: (line: string) => void,
): Promise<boolean> {
  assertMigrationClient(client, database);
  const problems = await reconcileRequests(client.db(database));
  for (const line of reconcileLines(problems)) print(line);
  return problems.length === 0;
}

/**
 * `npm run data:reconcile-requests`: checks the local container's database, as the migration
 * user. It prints request ids and problems, never a value from a request, and exits non-zero on
 * any problem.
 */
async function main(args: string[]): Promise<void> {
  if (args.length > 0) throw new ReconcileCommandError("Usage: reconcile-requests.ts");
  const env = reconcileEnvironment();
  const database = env.MONGODB_DATABASE || "hr_operations";
  if (!isValidDatabaseName(database)) {
    throw new ReconcileCommandError(
      "MONGODB_DATABASE must be 1 to 64 letters, digits, hyphens or underscores.",
    );
  }
  if (!env.MONGODB_ADMIN_PASSWORD) {
    throw new ReconcileCommandError("MONGODB_ADMIN_PASSWORD must be set.");
  }
  const port = process.env.HR_DATA_PORT || "27018";
  const client = createUserClient(`mongodb://127.0.0.1:${port}/?directConnection=true`, database, {
    username: userNames.admin,
    password: env.MONGODB_ADMIN_PASSWORD,
  });
  try {
    const clean = await runReconcileCommand(client, database, (line) => console.log(line));
    if (!clean) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

const isEntryPoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(reconcileFailureLine(error));
    process.exitCode = 1;
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
