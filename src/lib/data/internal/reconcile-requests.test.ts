import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  endingOf,
  RetentionCommandError,
  retentionFailureLine,
  retentionSettings,
} from "./retention";
import {
  listedProblems,
  problemsOf,
  ReconcileCommandError,
  reconcileFailureLine,
  reconcileLines,
} from "./reconcile-requests";

/*
 * The reconciliation rules on hand-made records: what backs a request's state and each decision.
 * The data tests run the whole check over every request they make.
 */

const t = (minute: number) => new Date(Date.UTC(2027, 2, 1, 9, minute));
const hr = "00000000-0000-4000-8000-0000000000a1";
const boss = "00000000-0000-4000-8000-0000000000b1";
const chain = ["manager", "hr"];

const decision = (
  stepIndex: number,
  outcome: string,
  deciderId: string | null,
  minute = stepIndex * 10,
) => ({
  _id: `d${stepIndex}`,
  stepIndex,
  stepKind: chain[stepIndex]!,
  outcome,
  deciderId,
  at: t(minute),
});
const submitted = (step: number) => ({ action: "requests.submitted", after: { step } });
const audit = (action: string, by: string, step: number, outcome: string) => ({
  action,
  actor: { authUserId: by },
  before: { step },
  after: { outcome },
});

describe("endingOf", () => {
  it("ends a request at its last decision, approved only when every step moved on", () => {
    const approved = [decision(0, "approved", boss), decision(1, "approved", hr, 20)];
    expect(endingOf(approved, chain)).toEqual({ state: "approved", at: t(20) });
    expect(endingOf([decision(0, "skipped", null), decision(1, "approved", hr)], chain)).toEqual({
      state: "approved",
      at: t(10),
    });
    for (const outcome of ["rejected", "withdrawn", "closed"]) {
      expect(endingOf([decision(0, outcome, boss)], chain)).toEqual({ state: outcome, at: t(0) });
    }
  });

  it("shows no ending for a half-decided request, a gap, a wrong kind, or a move past an end", () => {
    expect(endingOf([], chain)).toBeNull();
    expect(endingOf([decision(0, "approved", boss)], chain)).toBeNull();
    expect(endingOf([decision(1, "approved", hr)], chain)).toBeNull();
    expect(endingOf([{ ...decision(0, "approved", boss), stepKind: "hr" }], ["hr"])).toEqual({
      state: "approved",
      at: t(0),
    });
    expect(
      endingOf([{ ...decision(0, "approved", boss), stepKind: "manager" }], ["hr"]),
    ).toBeNull();
    expect(
      endingOf([decision(0, "rejected", boss), decision(1, "approved", hr)], chain),
    ).toBeNull();
    expect(endingOf([decision(0, "skipped", hr)], chain)).toBeNull();
  });
});

describe("problemsOf", () => {
  const approvedRequest = { state: "approved", chain, finalAt: t(20) };
  const approvedDecisions = [decision(0, "approved", boss), decision(1, "approved", hr, 20)];
  const approvedAudits = [
    submitted(0),
    audit("requests.step_decided", boss, 0, "approved"),
    audit("requests.step_decided", hr, 1, "approved"),
  ];

  it("finds nothing wrong with a request backed by its decisions and audit events", () => {
    expect(problemsOf(approvedRequest, approvedDecisions, approvedAudits)).toEqual([]);
    expect(
      problemsOf(
        { state: "pending", step: 1, chain },
        [decision(0, "approved", boss)],
        [submitted(0), audit("requests.step_decided", boss, 0, "approved")],
      ),
    ).toEqual([]);
    expect(
      problemsOf(
        { state: "withdrawn", chain, finalAt: t(5) },
        [decision(0, "withdrawn", hr, 5)],
        [submitted(0), audit("requests.withdrawn", hr, 0, "withdrawn")],
      ),
    ).toEqual([]);
  });

  it("accepts the skip at submit only when the submit event began the request at step 1", () => {
    const skipped = [decision(0, "skipped", null), decision(1, "approved", hr)];
    const backed = [submitted(1), audit("requests.step_decided", hr, 1, "approved")];
    expect(problemsOf(approvedRequest, skipped, backed)).toEqual([]);
    expect(
      problemsOf(approvedRequest, skipped, [
        submitted(0),
        audit("requests.step_decided", hr, 1, "approved"),
      ]),
    ).toEqual(["the skip of step 0 has no submit behind it"]);
  });

  it("finds a decision with no audit event, or one event used for two decisions", () => {
    expect(problemsOf(approvedRequest, approvedDecisions, approvedAudits.slice(0, 2))).toEqual([
      "the approved decision of step 1 has no audit",
    ]);
    const byOther = [
      submitted(0),
      audit("requests.step_decided", hr, 0, "approved"),
      approvedAudits[2]!,
    ];
    expect(problemsOf(approvedRequest, approvedDecisions, byOther)).toEqual([
      "the approved decision of step 0 has no audit",
    ]);
    // A close audited as a decision is not backed.
    expect(
      problemsOf(
        { state: "closed", chain, finalAt: t(0) },
        [decision(0, "closed", hr)],
        [submitted(0), audit("requests.step_decided", hr, 0, "closed")],
      ),
    ).toEqual(["the closed decision of step 0 has no audit"]);
  });

  it("finds a state its decisions don't show, a missing finalAt, and a missing submit", () => {
    expect(
      problemsOf({ ...approvedRequest, state: "rejected" }, approvedDecisions, approvedAudits),
    ).toEqual(["its decisions don't show it rejected"]);
    expect(problemsOf({ state: "approved", chain }, approvedDecisions, approvedAudits)).toEqual([
      "it has ended with no finalAt",
    ]);
    expect(problemsOf(approvedRequest, approvedDecisions, approvedAudits.slice(1))).toEqual([
      "it has no single requests.submitted event",
    ]);
    expect(
      problemsOf(
        { state: "pending", step: 0, chain },
        [decision(0, "approved", boss)],
        approvedAudits.slice(0, 2),
      ),
    ).toEqual(["its decisions don't lead to its current step"]);
  });

  it("names a stored state, outcome or step only by a known word or a small number", () => {
    const planted = "Planted <b>text</b> from a document";
    expect(
      problemsOf({ ...approvedRequest, state: planted }, approvedDecisions, approvedAudits),
    ).toEqual(["its decisions don't show it unknown"]);
    const odd = [
      decision(0, "approved", boss),
      { ...decision(1, "approved", hr, 20), outcome: planted, stepIndex: 1e9 },
    ];
    const problems = problemsOf({ state: "pending", step: 1, chain }, odd, approvedAudits);
    expect(problems).toContain("the unknown decision of step unknown has no audit");
    expect(problems.join(" ")).not.toContain("Planted");
  });
});

describe("what the commands print", () => {
  const secret = "s3cret-Pa55";
  const driverError = () =>
    Object.assign(
      new Error(`connect ECONNREFUSED mongodb://hr-admin:${secret}@127.0.0.1:27018/hr_operations`),
      { name: "MongoServerSelectionError" },
    );

  it("prints a driver's error by its name alone, never its message", () => {
    for (const line of [retentionFailureLine(driverError()), reconcileFailureLine(driverError())]) {
      expect(line).toContain("(MongoServerSelectionError)");
      expect(line).toContain("Check the database is running and the settings are right.");
      expect(line).not.toMatch(new RegExp(`${secret}|mongodb://|127\\.0\\.0\\.1`));
    }
    expect(retentionFailureLine("not an error")).toContain("(unknown error)");
  });

  it("prints the commands' own refusals as they are", () => {
    expect(retentionFailureLine(new RetentionCommandError("Usage: retention.ts [--apply]"))).toBe(
      "Retention stopped: Usage: retention.ts [--apply]",
    );
    expect(reconcileFailureLine(new ReconcileCommandError("Usage: reconcile-requests.ts"))).toBe(
      "Reconciliation stopped: Usage: reconcile-requests.ts",
    );
  });

  it("prints a request id only when it is shaped as one", () => {
    const lines = reconcileLines([
      { requestId: "Planted <b>id</b>", problem: "it has ended with no finalAt" },
      {
        requestId: "00000000-0000-4000-8000-0000000000c1",
        problem: "it has ended with no finalAt",
      },
    ]);
    expect(lines.slice(0, 2)).toEqual([
      "unknown id: it has ended with no finalAt",
      "00000000-0000-4000-8000-0000000000c1: it has ended with no finalAt",
    ]);
  });

  it("names the retention command's setting to fix, never its value", () => {
    const refusal = (env: Record<string, string | undefined>) => {
      try {
        retentionSettings(env as never);
      } catch (error) {
        return error;
      }
      return null;
    };
    const cases = [
      [
        { MONGODB_RETENTION_URL: "mongodb://127.0.0.1:27018" },
        "MONGODB_RETENTION_URL and MONGODB_DATABASE must be set.",
      ],
      [
        { MONGODB_RETENTION_URL: `postgres://u:${secret}@127.0.0.1/x`, MONGODB_DATABASE: "hr" },
        "MONGODB_RETENTION_URL must be a mongodb:// or mongodb+srv:// connection string.",
      ],
      [
        { MONGODB_RETENTION_URL: "mongodb://127.0.0.1:27018", MONGODB_DATABASE: "bad name" },
        "MONGODB_DATABASE must be 1 to 64 letters, digits, hyphens or underscores.",
      ],
    ] as const;
    for (const [env, sentence] of cases) {
      const error = refusal(env);
      expect(error).toBeInstanceOf(RetentionCommandError);
      expect(retentionFailureLine(error)).toBe(`Retention stopped: ${sentence}`);
    }
    // A remote host without TLS: the reader's own sentence, with no host or password in it.
    const remote = refusal({
      MONGODB_RETENTION_URL: `mongodb://u:${secret}@db.example.org:27017/hr`,
      MONGODB_DATABASE: "hr",
    });
    expect(remote).toBeInstanceOf(RetentionCommandError);
    expect(retentionFailureLine(remote)).not.toMatch(new RegExp(`${secret}|example\\.org`));
  });

  it("lists at most fifty problems by request id, then their count", () => {
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const problems = Array.from({ length: 60 }, (_, n) => ({
      requestId: id(n),
      problem: "it has ended with no finalAt",
    }));
    const lines = reconcileLines(problems);
    expect(lines).toHaveLength(listedProblems + 1);
    expect(lines[0]).toBe(`${id(0)}: it has ended with no finalAt`);
    expect(lines.at(-1)).toBe("60 problems found.");
    expect(reconcileLines([])).toEqual([
      "Every request is backed by its decisions and audit events.",
    ]);
  });
});

describe("the check's source", () => {
  /*
   * The check signs in as the migration user, which the database lets write, so its source is held
   * to reading: every collection call is a find, a count or an aggregation, no aggregation writes
   * its result, and no database command is run. The data tests also run it through a recording.
   */
  const source = readFileSync(
    join(process.cwd(), "src/lib/data/internal/reconcile-requests.ts"),
    "utf8",
  );

  it("calls only find, countDocuments and aggregate on a collection", () => {
    const calls = [...source.matchAll(/\.collection\([^)]*\)\s*\.(\w+)\(/g)].map((m) => m[1]);
    expect(calls.length).toBeGreaterThan(0);
    for (const method of calls) expect(["find", "countDocuments", "aggregate"]).toContain(method);
  });

  it("names no write, database command or result-writing stage", () => {
    expect(source).not.toMatch(
      /\.(insert\w*|update\w*|replace\w*|delete\w*|findOneAnd\w+|bulkWrite|initialize\w*BulkOp|drop\w*|rename\w*|create\w*Index\w*|createCollection|command|runCursorCommand|admin)\(/,
    );
    expect(source).not.toMatch(/\$merge|\$out\b/);
  });

  it("would notice a write (fixture)", () => {
    const writing = "await db.collection(collections.requests).updateOne(filter, change);";
    expect(writing).toMatch(/\.collection\([^)]*\)\s*\.(\w+)\(/);
    expect(writing.match(/\.collection\([^)]*\)\s*\.(\w+)\(/)![1]).toBe("updateOne");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
