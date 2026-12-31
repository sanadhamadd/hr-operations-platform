import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import type { ClientSession, Db, Document, MongoClient } from "mongodb";
import { describe, expect, it } from "vitest";

import {
  accessLogHandles,
  contentContext,
  formContext,
  maxNearestQuestions,
  nearestQuestionVectors,
  noticeHandles,
  provisionerContext,
  questionContext,
  requestContext,
  suggestionContext,
  transactionContext,
} from "./transaction";

const root = process.cwd();
const toPosix = (path: string) => path.split(sep).join("/");

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [toPosix(relative(root, path))]
      : [];
  });
}

const applicationFiles = sourceFiles(join(root, "src"));

/** A stand-in database whose collections record every call with its options. */
function fakeDatabase() {
  const calls: { collection: string; method: string; options: unknown }[] = [];
  const collection = (name: string) =>
    new Proxy(
      {},
      {
        get:
          (_target, method: string) =>
          (...args: unknown[]) => {
            calls.push({ collection: name, method, options: args.at(-1) });
            if (method === "find") return { toArray: async () => [] };
            return Promise.resolve({ acknowledged: true, insertedId: 1, matchedCount: 1 });
          },
      },
    );
  return { db: { collection } as unknown as Db, calls };
}

const session = { id: "transaction session" } as unknown as ClientSession;
const handles = ["auditEvents", "departments", "locations", "memberships", "people"];
const methods = [
  "countDocuments",
  "findMany",
  "findOne",
  "findOneAndUpdate",
  "insertOne",
  "updateMany",
  "updateOne",
];

describe("the transaction context", () => {
  it("offers exactly the bound handles, touchGuards and the two use records", () => {
    const tx = transactionContext(fakeDatabase().db, session);
    expect(Object.keys(tx).sort()).toEqual(
      [
        ...handles,
        "permissions",
        "recordPasswordExpiryUse",
        "recordEnrolmentGrantUse",
        "touchGuards",
      ].sort(),
    );
    for (const name of handles) {
      expect(Object.keys(tx[name as keyof typeof tx]).sort()).toEqual(methods);
    }
    // Grants are read-only inside a transaction: only the command-line provisioner writes them.
    expect(Object.keys(tx.permissions).sort()).toEqual(["countDocuments", "findMany", "findOne"]);
  });

  it("gives the provisioner the same handles, with permissions writable and the trust registry", async () => {
    const { db, calls } = fakeDatabase();
    const tx = provisionerContext(db, session);
    expect(Object.keys(tx).sort()).toEqual(
      [
        ...handles,
        "permissions",
        "factorTrust",
        "enrolmentGrants",
        "enrolmentGrantUses",
        "touchGuards",
      ].sort(),
    );
    expect(Object.keys(tx.permissions).sort()).toEqual(methods);
    expect(Object.keys(tx.factorTrust).sort()).toEqual(methods);
    // Grants are read and inserted, never changed.
    expect(Object.keys(tx.enrolmentGrants).sort()).toEqual(["findMany", "findOne", "insertOne"]);
    // Use records are read only here: only the people service spends a grant.
    expect(Object.keys(tx.enrolmentGrantUses).sort()).toEqual([
      "countDocuments",
      "findMany",
      "findOne",
    ]);
    expect(Object.isFrozen(tx)).toBe(true);
    await tx.permissions.updateOne({}, { $set: {} }, { session: { id: "other" } } as never);
    expect(calls).toEqual([
      {
        collection: "permissions",
        method: "updateOne",
        options: expect.objectContaining({ session }),
      },
    ]);
  });

  it("gives the content service policies and FAQs to write, appends only, and records to read", async () => {
    const { db, calls } = fakeDatabase();
    const tx = contentContext(db, session);
    expect(Object.keys(tx).sort()).toEqual(
      [
        "auditEvents",
        "contentEvents",
        "departments",
        "faqVersions",
        "faqs",
        "forms",
        "memberships",
        "people",
        "policies",
        "policyVersions",
        "questionGroups",
        "openKeys",
        "questions",
        "questionTexts",
        "questionEvents",
        "faqSuggestions",
        "faqSuggestionTexts",
        "faqSuggestionWithdrawals",
        "suggestionEvents",
      ].sort(),
    );
    expect(Object.keys(tx.policies).sort()).toEqual(methods);
    // Deciding a suggestion: no insert of an outline, its words or a withdrawal, and no removal.
    expect(Object.keys(tx.faqSuggestions).sort()).toEqual(["findOne", "updateOne"]);
    expect(Object.keys(tx.faqSuggestionTexts)).toEqual(["updateOne"]);
    expect(Object.keys(tx.faqSuggestionWithdrawals)).toEqual(["findOne"]);
    expect(Object.keys(tx.suggestionEvents)).toEqual(["insertOne"]);
    // Answering a question group: no insert of a group or a question, and no removal but a key's.
    expect(Object.keys(tx.questionGroups).sort()).toEqual(["findOne", "updateOne"]);
    expect(Object.keys(tx.openKeys).sort()).toEqual(["deleteOne", "findOne"]);
    expect(Object.keys(tx.questions)).toEqual(["findMany"]);
    expect(Object.keys(tx.questionTexts)).toEqual(["findMany"]);
    expect(Object.keys(tx.questionEvents)).toEqual(["insertOne"]);
    expect(Object.keys(tx.faqs).sort()).toEqual(methods);
    // Published versions and FAQ versions are snapshots: no update of any kind is reachable.
    expect(Object.keys(tx.policyVersions).sort()).toEqual(["findMany", "findOne", "insertOne"]);
    expect(Object.keys(tx.faqVersions).sort()).toEqual(["findMany", "findOne", "insertOne"]);
    expect(Object.keys(tx.departments).sort()).toEqual(["countDocuments", "findMany", "findOne"]);
    // Forms are read only, to check an FAQ's linked form; the publisher alone writes them.
    expect(Object.keys(tx.forms)).toEqual(["findOne"]);
    expect(Object.keys(tx.auditEvents)).toEqual(["insertOne"]);
    expect(Object.keys(tx.contentEvents)).toEqual(["insertOne"]);
    expect(Object.keys(tx.memberships).sort()).toEqual(["countDocuments", "findMany", "findOne"]);
    expect(Object.keys(tx.people).sort()).toEqual(["countDocuments", "findMany", "findOne"]);
    for (const handle of Object.values(tx)) expect(Object.isFrozen(handle)).toBe(true);
    await tx.contentEvents.insertOne({ kind: "policy.created" }, {
      session: { id: "other" },
    } as never);
    expect(calls).toEqual([
      {
        collection: "contentEvents",
        method: "insertOne",
        options: expect.objectContaining({ session }),
      },
    ]);
  });

  it("gives the question service words to append, keys to delete, and nothing else to remove", async () => {
    const { db, calls } = fakeDatabase();
    const tx = questionContext(db, session);
    expect(Object.keys(tx).sort()).toEqual(
      [
        "auditEvents",
        "dailyAsks",
        "memberships",
        "openKeys",
        "people",
        "questionGroups",
        "questionTexts",
        "questionVectors",
        "questions",
      ].sort(),
    );
    expect(Object.keys(tx.questions).sort()).toEqual(methods);
    expect(Object.keys(tx.questionGroups).sort()).toEqual(methods);
    // A question's words and asker are never changed; the TTL alone removes them.
    expect(Object.keys(tx.questionTexts).sort()).toEqual(["findMany", "findOne", "insertOne"]);
    expect(Object.keys(tx.openKeys).sort()).toEqual(["deleteOne", "findOne", "insertOne"]);
    expect(Object.keys(tx.dailyAsks).sort()).toEqual(["findOne", "updateOne"]);
    // A vector is inserted once, never read back in a transaction, changed or removed.
    expect(Object.keys(tx.questionVectors)).toEqual(["insertOne"]);
    expect(Object.keys(tx.auditEvents)).toEqual(["insertOne"]);
    expect(Object.keys(tx.memberships).sort()).toEqual(["countDocuments", "findMany", "findOne"]);
    expect(Object.keys(tx.people).sort()).toEqual(["countDocuments", "findMany", "findOne"]);
    for (const handle of Object.values(tx)) expect(Object.isFrozen(handle)).toBe(true);
    await tx.questionTexts.insertOne({ text: "words" }, { session: { id: "other" } } as never);
    expect(calls).toEqual([
      {
        collection: "questionTexts",
        method: "insertOne",
        options: expect.objectContaining({ session }),
      },
    ]);
  });

  it("lets only the question service open a question transaction", () => {
    const callers = applicationFiles
      .filter((file) => file !== "src/lib/data/internal/privileged/transaction.ts")
      .filter((file) => readFileSync(join(root, file), "utf8").includes("inQuestionTransaction"));
    expect(callers).toEqual(["src/lib/data/internal/privileged/question-service.ts"]);
  });

  it("gives the suggestion service outlines and withdrawals to append, words to insert unread, and no update or removal", async () => {
    const { db, calls } = fakeDatabase();
    const tx = suggestionContext(db, session);
    expect(Object.keys(tx).sort()).toEqual(
      [
        "auditEvents",
        "faqSuggestionTexts",
        "faqSuggestionWithdrawals",
        "faqSuggestions",
        "faqs",
        "memberships",
        "people",
        "suggestionCounts",
      ].sort(),
    );
    // No update on an outline, so the service can't record a decision.
    expect(Object.keys(tx.faqSuggestions).sort()).toEqual(["findMany", "findOne", "insertOne"]);
    expect(Object.keys(tx.faqSuggestionWithdrawals).sort()).toEqual([
      "findMany",
      "findOne",
      "insertOne",
    ]);
    // The words are written once and never read back here.
    expect(Object.keys(tx.faqSuggestionTexts)).toEqual(["insertOne"]);
    expect(Object.keys(tx.suggestionCounts).sort()).toEqual(["findOne", "updateOne"]);
    expect(Object.keys(tx.faqs)).toEqual(["findOne"]);
    expect(Object.keys(tx.auditEvents)).toEqual(["insertOne"]);
    expect(Object.keys(tx.memberships).sort()).toEqual(["countDocuments", "findMany", "findOne"]);
    expect(Object.keys(tx.people).sort()).toEqual(["countDocuments", "findMany", "findOne"]);
    for (const handle of Object.values(tx)) expect(Object.isFrozen(handle)).toBe(true);
    await tx.faqSuggestionTexts.insertOne({ reason: "r" }, { session: { id: "other" } } as never);
    expect(calls).toEqual([
      {
        collection: "faqSuggestionTexts",
        method: "insertOne",
        options: expect.objectContaining({ session }),
      },
    ]);
  });

  it("lets only the suggestion service open a suggestion transaction", () => {
    const callers = applicationFiles
      .filter((file) => file !== "src/lib/data/internal/privileged/transaction.ts")
      .filter((file) => readFileSync(join(root, file), "utf8").includes("inSuggestionTransaction"));
    expect(callers).toEqual(["src/lib/data/internal/privileged/suggestion-service.ts"]);
  });

  it("gives the form publisher forms to read, insert and update, and versions and audit to append", async () => {
    const { db, calls } = fakeDatabase();
    const tx = formContext(db, session);
    expect(Object.keys(tx).sort()).toEqual(["auditEvents", "departments", "formVersions", "forms"]);
    // A form is never removed; a version is never changed or removed.
    expect(Object.keys(tx.forms).sort()).toEqual(["findOne", "insertOne", "updateOne"]);
    expect(Object.keys(tx.formVersions).sort()).toEqual(["findOne", "insertOne"]);
    expect(Object.keys(tx.auditEvents)).toEqual(["insertOne"]);
    // Read only, to check that a department audience exists.
    expect(Object.keys(tx.departments)).toEqual(["findOne"]);
    for (const handle of Object.values(tx)) expect(Object.isFrozen(handle)).toBe(true);
    await tx.formVersions.insertOne({ number: 1 }, { session: { id: "other" } } as never);
    expect(calls).toEqual([
      {
        collection: "formVersions",
        method: "insertOne",
        options: expect.objectContaining({ session }),
      },
    ]);
  });

  it("lets only the form publisher open a form transaction", () => {
    const callers = applicationFiles
      .filter((file) => file !== "src/lib/data/internal/privileged/transaction.ts")
      .filter((file) => readFileSync(join(root, file), "utf8").includes("inFormTransaction"));
    expect(callers).toEqual(["src/lib/data/internal/privileged/form-publisher.ts"]);
  });

  it("gives the notification service notice reads and mark inserts, and nothing else", () => {
    const named: string[] = [];
    const collection = (name: string) => {
      named.push(name);
      const methods = ["findOne", "find", "insertOne", "insertMany", "updateOne", "deleteOne"];
      return Object.fromEntries(methods.map((method) => [method, () => undefined]));
    };
    const client = { db: () => ({ collection }) } as unknown as MongoClient;
    const handles = noticeHandles(client, "hr");
    expect(named.sort()).toEqual(["notificationReads", "notifications"]);
    expect(Object.keys(handles).sort()).toEqual(["notificationReads", "notifications"]);
    expect(Object.keys(handles.notifications).sort()).toEqual(["find", "findOne"]);
    expect(Object.keys(handles.notificationReads).sort()).toEqual(["insertMany", "insertOne"]);
    expect(Object.isFrozen(handles)).toBe(true);
    expect(Object.isFrozen(handles.notifications)).toBe(true);
    expect(Object.isFrozen(handles.notificationReads)).toBe(true);
  });

  it("lets only the notification service take the notice handles", () => {
    const callers = applicationFiles
      .filter((file) => file !== "src/lib/data/internal/privileged/transaction.ts")
      .filter((file) => readFileSync(join(root, file), "utf8").includes("noticeHandles"));
    expect(callers).toEqual(["src/lib/data/internal/privileged/notification-service.ts"]);
  });

  it("lets only the question service search question vectors", () => {
    const callers = applicationFiles
      .filter((file) => file !== "src/lib/data/internal/privileged/transaction.ts")
      .filter((file) => readFileSync(join(root, file), "utf8").includes("nearestQuestionVectors"));
    expect(callers).toEqual(["src/lib/data/internal/privileged/question-service.ts"]);
  });

  it("returns a nearest search's ids and scores only, never a vector", async () => {
    let pipeline: Document[] = [];
    let options: Document = {};
    const client = {
      db: () => ({
        collection: (name: string) => {
          expect(name).toBe("questionVectors");
          return {
            aggregate: (stages: Document[], given: Document) => {
              pipeline = stages;
              options = given;
              return {
                toArray: async () => [{ _id: "q1", score: 0.9, embedding: [1], text: "words" }],
              };
            },
          };
        },
      }),
    } as unknown as MongoClient;
    const now = new Date("2026-12-16T00:00:00Z");
    const hits = await nearestQuestionVectors(client, "hr", {
      vector: [0.1],
      model: "m",
      now,
      limit: 500,
      maxTimeMS: 1_500,
    });
    expect(hits).toEqual([{ questionId: "q1", score: 0.9 }]);
    const search = pipeline[0]!.$vectorSearch as Document;
    expect(search.limit).toBe(maxNearestQuestions);
    expect(search.filter).toEqual({
      $and: [{ embeddingModel: { $eq: "m" } }, { expiresAt: { $gt: now } }],
    });
    expect(pipeline[1]).toEqual({ $project: { _id: 1, score: { $meta: "vectorSearchScore" } } });
    // The search has a time limit of its own, the part of the grouping's limit that is left.
    expect(options).toEqual({ maxTimeMS: 1_500 });
  });

  it("gives the request service drafts to change, counts to raise, forms only to read, and a request's parts only to insert", async () => {
    const { db, calls } = fakeDatabase();
    const tx = requestContext(db, session);
    const insertOnly = [
      "auditEvents",
      "requestAnswers",
      "requestEvents",
      "requestNotes",
      "requestRecords",
    ] as const;
    expect(Object.keys(tx).sort()).toEqual(
      [
        "dailyCounts",
        "formVersions",
        "forms",
        "memberships",
        "people",
        "requestDecisions",
        "requestDrafts",
        "requests",
        "touchGuards",
        ...insertOnly,
      ].sort(),
    );
    for (const name of insertOnly) expect(Object.keys(tx[name])).toEqual(["insertOne"]);
    // A request is found, inserted and moved on by a decision; it is never removed. A decision is
    // found and inserted, never changed or removed.
    expect(Object.keys(tx.requests).sort()).toEqual(["findOne", "insertOne", "updateOne"]);
    expect(Object.keys(tx.requestDecisions).sort()).toEqual(["findOne", "insertOne"]);
    const read = ["countDocuments", "findMany", "findOne"];
    for (const name of ["forms", "formVersions", "memberships", "people"] as const) {
      expect(Object.keys(tx[name]).sort()).toEqual(read);
    }
    expect(Object.keys(tx.requestDrafts).sort()).toEqual(
      ["deleteOne", "findMany", "findOne", "insertOne", "updateOne"].sort(),
    );
    expect(Object.keys(tx.dailyCounts).sort()).toEqual(["findOne", "updateOne"]);
    expect(Object.isFrozen(tx)).toBe(true);
    for (const handle of Object.values(tx)) {
      if (typeof handle !== "function") expect(Object.isFrozen(handle)).toBe(true);
    }
    await tx.requestDrafts.deleteOne({ _id: "d1" });
    await tx.dailyCounts.updateOne({ _id: "k" }, { $inc: { count: 1 } }, {
      session: { id: "other" },
    } as never);
    expect(calls).toEqual([
      { collection: "requestDrafts", method: "deleteOne", options: { session } },
      {
        collection: "dailyCounts",
        method: "updateOne",
        options: expect.objectContaining({ session }),
      },
    ]);
    // The guards are touched in the same session, and an unknown one is refused.
    await tx.touchGuards(["reportingLines"]);
    expect(calls.at(-1)).toEqual({
      collection: "orgGuards",
      method: "updateOne",
      options: { session },
    });
    // @ts-expect-error: only the seeded guards are accepted.
    await expect(tx.touchGuards(["somethingElse"])).rejects.toThrow(/Unknown/);
  });

  it("lets only the request service open a request transaction", () => {
    const callers = applicationFiles
      .filter((file) => file !== "src/lib/data/internal/privileged/transaction.ts")
      .filter((file) => readFileSync(join(root, file), "utf8").includes("inRequestTransaction"));
    expect(callers).toEqual(["src/lib/data/internal/privileged/request-service.ts"]);
  });

  it("lets only the content service open a content transaction", () => {
    const callers = applicationFiles
      .filter((file) => file !== "src/lib/data/internal/privileged/transaction.ts")
      .filter((file) => readFileSync(join(root, file), "utf8").includes("inContentTransaction"));
    expect(callers).toEqual(["src/lib/data/internal/privileged/content-service.ts"]);
  });

  it("records a password expiry's use as one insert, in the transaction's session", async () => {
    const calls: unknown[][] = [];
    const db = {
      collection: (name: string) => ({
        insertOne: async (...args: unknown[]) => {
          calls.push([name, ...args]);
          return { acknowledged: true };
        },
      }),
    } as unknown as Db;
    const tx = transactionContext(db, session);
    const expiresAt = new Date("2026-12-04T12:00:00Z");
    const usedAt = new Date("2026-12-03T12:00:00Z");
    const userId = "00000000-0000-4000-8000-000000000001";
    await tx.recordPasswordExpiryUse(userId, expiresAt, usedAt);
    expect(calls).toEqual([
      ["passwordExpiryUses", { _id: `${userId}:${expiresAt.getTime()}`, usedAt }, { session }],
    ]);
  });

  it("runs every handle method in the transaction's session, whatever the caller passes", async () => {
    const { db, calls } = fakeDatabase();
    const tx = transactionContext(db, session);
    const other = { session: { id: "another session" } } as never;

    await tx.people.findOne({}, other);
    await tx.people.findMany({}, { limit: 10 });
    await tx.people.countDocuments({}, other);
    await tx.people.insertOne({}, other);
    await tx.people.updateOne({}, { $set: {} }, other);
    await tx.people.updateMany({}, { $set: {} }, other);
    await tx.people.findOneAndUpdate({}, { $set: {} }, other);
    await tx.touchGuards(["activePeopleManagers"]);

    expect(calls).toHaveLength(8);
    for (const call of calls) {
      expect((call.options as { session: unknown }).session).toBe(session);
    }
  });

  it.each([undefined, 0, 1_001, 2.5])("refuses findMany with the limit %s", async (limit) => {
    const tx = transactionContext(fakeDatabase().db, session);
    await expect(tx.people.findMany({}, { limit } as never)).rejects.toThrow(/limit/);
  });

  it("refuses an unknown guard", async () => {
    const tx = transactionContext(fakeDatabase().db, session);
    // @ts-expect-error: only the seeded guards are accepted.
    await expect(tx.touchGuards(["somethingElse"])).rejects.toThrow(/Unknown/);
  });
});

/** The files among `files` (path to text) that contain `token`, sorted. */
const naming = (token: string, files: [string, string][]) =>
  files
    .filter(([, text]) => text.includes(token))
    .map(([path]) => path)
    .sort();

describe("organisation guards", () => {
  it("would catch another file naming them", () => {
    expect(
      naming("orgGuards", [
        ["src/lib/data/internal/provisioner/provisioner.ts", 'tx.touchGuards(["reportingLines"])'],
        ["src/app/page.tsx", "db.collection(collections.orgGuards)"],
      ]),
    ).toEqual(["src/app/page.tsx"]);
  });

  it("are named only where they are defined, granted, seeded and touched", () => {
    // rules.ts and the provisioner touch guards through tx.touchGuards and never name the
    // collection, so they are not listed.
    const files = applicationFiles.map((file): [string, string] => [
      file,
      readFileSync(join(root, file), "utf8"),
    ]);
    expect(naming("orgGuards", files)).toEqual(
      [
        "src/lib/data/internal/collections.ts",
        "src/lib/data/internal/migrations/0003-memberships-audit-and-guards.ts",
        "src/lib/data/internal/privileged/transaction.ts",
        "src/lib/data/internal/security/roles.ts",
        "src/lib/data/internal/seed/seed.ts",
      ].sort(),
    );
  });
});

/** Calls that would let a privileged module query the client outside a transaction. */
function rawClientCalls(source: string): string[] {
  return [...source.matchAll(/\.(db|collection|startSession|withSession)\s*\(/g)].map(
    (match) => match[0],
  );
}

describe("privileged modules and the provisioner", () => {
  it("recognises a raw client call", () => {
    expect(rawClientCalls('const people = client.db("hr").collection("people");')).toEqual([
      ".db(",
      ".collection(",
    ]);
  });

  it("use the client only through inTransaction", () => {
    const offending = applicationFiles
      .filter(
        (file) =>
          (file.startsWith("src/lib/data/internal/privileged/") ||
            file.startsWith("src/lib/data/internal/provisioner/")) &&
          file !== "src/lib/data/internal/privileged/transaction.ts",
      )
      .flatMap((file) =>
        rawClientCalls(readFileSync(join(root, file), "utf8")).map((call) => `${file}: ${call}`),
      );
    expect(offending).toEqual([]);
  });
});

describe("the access log's handles", () => {
  it("are one insert into accessEvents, frozen, with no session", async () => {
    const calls: { name: string; method: string; args: unknown[] }[] = [];
    const client = {
      db: (database: string) => {
        expect(database).toBe("hr");
        return {
          collection: (name: string) =>
            new Proxy(
              {},
              {
                get:
                  (_target, method: string) =>
                  (...args: unknown[]) => {
                    calls.push({ name, method, args });
                    return Promise.resolve({ acknowledged: true, insertedId: "x" });
                  },
              },
            ),
        };
      },
    } as unknown as MongoClient;
    const handles = accessLogHandles(client, "hr");
    expect(Object.keys(handles)).toEqual(["accessEvents"]);
    expect(Object.keys(handles.accessEvents)).toEqual(["insertOne"]);
    expect(Object.isFrozen(handles)).toBe(true);
    expect(Object.isFrozen(handles.accessEvents)).toBe(true);
    await handles.accessEvents.insertOne({ _id: "x" });
    expect(calls).toEqual([
      { name: "accessEvents", method: "insertOne", args: [{ _id: "x" }, {}] },
    ]);
  });

  it("are taken by the access log alone", () => {
    const callers = applicationFiles
      .filter((file) => file !== "src/lib/data/internal/privileged/transaction.ts")
      .filter((file) => readFileSync(join(root, file), "utf8").includes("accessLogHandles"));
    expect(callers).toEqual(["src/lib/data/internal/privileged/access-log.ts"]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
