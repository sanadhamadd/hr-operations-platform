import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { getPerson, openPersonRecord, recordingDownLine } from "@/lib/data/access/people";
import { collections } from "@/lib/data/internal/collections";
import {
  createMongoClient,
  type Db,
  type Document,
  type MongoClient,
} from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";
import {
  AccessLogTimeout,
  accessLogUser,
  createAccessLog,
  failureName,
  recordLimitMs,
} from "@/lib/data/internal/privileged/access-log";
import { accessLogRole } from "@/lib/data/internal/security/roles";
import { userNames } from "@/lib/data/internal/setup";

import {
  addMember,
  addOrg,
  capsFor,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./access/fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * The access log on the real server: HR's opening of a person's record writes one entry per
 * opening, as the access log's own login, with no content; it fails open when the entry can't be
 * written. A coverage test names the four reads that record and the one page that never does.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
let hr: Capabilities;
let manager: Capabilities;
let hrMember: { authUserId: string; person: Document };
let report: { authUserId: string; person: Document };
/**
 * Clients over the connection strings the code itself reads. The test database's own logins for
 * these users no longer work here: the setup below gives the app and access log users new
 * passwords, as useAppDatabase does.
 */
const opened: MongoClient[] = [];
const clientFrom = (name: "MONGODB_URL" | "MONGODB_ACCESS_LOG_URL") => {
  const client = createMongoClient(process.env[name]!);
  opened.push(client);
  return client;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const entriesFor = (subject: Document) =>
  root
    .collection<Document>(collections.accessEvents)
    .find({ subjectPersonId: subject._id })
    .sort({ at: 1 })
    .toArray();

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  // The access log's connection string, as setup writes it, with a password known here.
  const password = randomBytes(18).toString("base64url");
  await root.command({ updateUser: userNames.accessLog, pwd: password });
  const appUrl = new URL(process.env.MONGODB_URL!);
  process.env.MONGODB_ACCESS_LOG_URL = `mongodb://${userNames.accessLog}:${password}@${appUrl.host}/?directConnection=true&authSource=${db.name}`;

  org = await addOrg(root);
  const boss = await addMember(root, org, { role: "manager" });
  hrMember = await addMember(root, org, { role: "hr", permissions: [] });
  report = await addMember(root, org, {}, { managerId: boss.person._id });
  hr = await capsFor(sessionFor(hrMember.authUserId));
  manager = await capsFor(sessionFor(boss.authUserId));
}, 180_000);

afterAll(async () => {
  await Promise.all(opened.map((client) => client.close()));
  await db?.drop();
});

describe("opening a person's record", () => {
  it("writes one entry per opening, naming who, whose and when, and nothing of the record", async () => {
    const before = new Date();
    const first = await openPersonRecord(hr, String(report.person._id));
    const second = await openPersonRecord(hr, String(report.person._id));
    expect(first?.recordingDown).toBe(false);
    expect(second?.person.id).toBe(String(report.person._id));

    const entries = await entriesFor(report.person);
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(Object.keys(entry).sort()).toEqual(
        ["_id", "at", "ref", "requestId", "subjectPersonId", "viewer", "what"].sort(),
      );
      expect(String(entry._id)).toMatch(uuid);
      expect(entry.what).toBe("person");
      expect(String(entry.ref)).toBe(String(report.person._id));
      expect(String(entry.subjectPersonId)).toBe(String(report.person._id));
      expect({ ...entry.viewer, personId: String(entry.viewer.personId) }).toEqual({
        personId: String(hrMember.person._id),
        authUserId: hrMember.authUserId,
        role: "hr",
      });
      expect(String(entry.requestId)).toMatch(uuid);
      expect((entry.at as Date).getTime()).toBeGreaterThanOrEqual(before.getTime() - 1_000);
    }
    // Random ids, and a request id each: two openings, two entries.
    expect(entries[0]!._id).not.toBe(entries[1]!._id);
    expect(entries[0]!.requestId).not.toBe(entries[1]!.requestId);
  });

  it("records nothing for a person with no record, nor for a lookup through getPerson", async () => {
    const missing = "64b7f0c2a1b2c3d4e5f6ffff";
    expect(await openPersonRecord(hr, missing)).toBeNull();
    expect(await openPersonRecord(hr, "not-an-id")).toBeNull();
    const before = await root.collection(collections.accessEvents).countDocuments();
    expect(await getPerson(hr, String(report.person._id))).not.toBeNull();
    expect(await getPerson(manager, String(report.person._id))).not.toBeNull();
    expect(await root.collection(collections.accessEvents).countDocuments()).toBe(before);
  });

  it("is HR's read alone: a manager is refused before anything is read or written", async () => {
    const before = await root.collection(collections.accessEvents).countDocuments();
    await expect(openPersonRecord(manager, String(report.person._id))).rejects.toMatchObject({
      name: "ReadRefused",
    });
    expect(await root.collection(collections.accessEvents).countDocuments()).toBe(before);
  });

  it("fails open: shows the record, logs a fixed line, and says recording is down", async () => {
    const role = [{ role: accessLogRole.name, db: db.name }];
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await root.command({ revokeRolesFromUser: userNames.accessLog, roles: role });
    try {
      const before = await root.collection(collections.accessEvents).countDocuments();
      const opened = await openPersonRecord(hr, String(report.person._id));
      expect(opened?.recordingDown).toBe(true);
      expect(opened?.person.id).toBe(String(report.person._id));
      // The failure's name beside the fixed line: the refused insert, never its message.
      expect(logged.mock.calls).toEqual([[recordingDownLine, "MongoServerError"]]);
      expect(await root.collection(collections.accessEvents).countDocuments()).toBe(before);
    } finally {
      await root.command({ grantRolesToUser: userNames.accessLog, roles: role });
      logged.mockRestore();
    }
    // Recording resumes once the entry can be written again.
    expect((await openPersonRecord(hr, String(report.person._id)))?.recordingDown).toBe(false);
  });
});

describe("the access log itself", () => {
  it("is the access log user setup makes, and refuses any other login", async () => {
    expect(accessLogUser).toBe(userNames.accessLog);
    expect(() => createAccessLog({ client: clientFrom("MONGODB_URL"), database: db.name })).toThrow(
      "The access log must connect as the access log user of its database.",
    );
  });

  it("refuses an entry that doesn't name a member, a subject or a well-formed ref", async () => {
    const log = createAccessLog({
      client: clientFrom("MONGODB_ACCESS_LOG_URL"),
      database: db.name,
    });
    const viewer = {
      personId: String(hrMember.person._id),
      authUserId: hrMember.authUserId,
      role: "hr" as const,
    };
    const subject = String(report.person._id);
    const requestId = "00000000-0000-4000-8000-00000000f001";
    const before = await root.collection(collections.accessEvents).countDocuments();
    for (const work of [
      log.recordAccess({ ...viewer, personId: "x" }, "person", subject, subject, { requestId }),
      log.recordAccess({ ...viewer, role: "owner" as never }, "person", subject, subject, {
        requestId,
      }),
      log.recordAccess(viewer, "person", "not-an-id", subject, { requestId }),
      log.recordAccess(viewer, "request", subject, subject, { requestId }),
      log.recordAccess(viewer, "person", subject, "nobody", { requestId }),
      log.recordAccess(viewer, "person", subject, subject, { requestId: "" }),
    ]) {
      await expect(work).rejects.toBeInstanceOf(TypeError);
    }
    expect(await root.collection(collections.accessEvents).countDocuments()).toBe(before);
  });
});

describe("the four subjects against the stored rule", () => {
  const requestId = "00000000-0000-4000-8000-00000000f002";
  const groupId = "00000000-0000-4000-8000-00000000a001";
  const requestRef = "00000000-0000-4000-8000-00000000a002";
  const suggestionRef = "00000000-0000-4000-8000-00000000a003";
  const viewer = () => ({
    personId: String(hrMember.person._id),
    authUserId: hrMember.authUserId,
    role: "hr" as const,
  });
  const log = async () =>
    createAccessLog({ client: clientFrom("MONGODB_ACCESS_LOG_URL"), database: db.name });

  it("stores each subject with its own ref and subject, as migration 29's validator requires", async () => {
    const subject = String(report.person._id);
    const recordAccess = (await log()).recordAccess;
    await recordAccess(viewer(), "person", subject, subject, { requestId });
    await recordAccess(viewer(), "request", requestRef, subject, { requestId });
    await recordAccess(viewer(), "question_group", groupId, null, { requestId });
    await recordAccess(viewer(), "suggestion", suggestionRef, subject, { requestId });
    const stored = await root
      .collection<Document>(collections.accessEvents)
      .find({ requestId })
      .toArray();
    const byKind = Object.fromEntries(stored.map((entry) => [entry.what, entry]));
    expect(Object.keys(byKind).sort()).toEqual([
      "person",
      "question_group",
      "request",
      "suggestion",
    ]);
    expect(String(byKind.person!.ref)).toBe(subject);
    expect(byKind.request!.ref).toBe(requestRef);
    expect(byKind.question_group!.ref).toBe(groupId);
    expect(byKind.question_group!.subjectPersonId).toBeNull();
    expect(byKind.suggestion!.ref).toBe(suggestionRef);
    for (const kind of ["person", "request", "suggestion"]) {
      expect(String(byKind[kind]!.subjectPersonId), kind).toBe(subject);
    }
  });

  it("refuses a wrong ref type or subject for each, before the database sees it", async () => {
    const subject = String(report.person._id);
    const recordAccess = (await log()).recordAccess;
    const before = await root.collection(collections.accessEvents).countDocuments();
    for (const [what, ref, subjectPersonId] of [
      ["person", groupId, subject],
      ["person", subject, null],
      ["request", subject, subject],
      ["request", requestRef, null],
      ["question_group", subject, null],
      ["question_group", groupId, subject],
      ["suggestion", subject, subject],
      ["suggestion", suggestionRef, null],
    ] as const) {
      await expect(
        recordAccess(viewer(), what, ref, subjectPersonId, { requestId }),
        `${what} ${ref} ${subjectPersonId}`,
      ).rejects.toBeInstanceOf(TypeError);
    }
    expect(await root.collection(collections.accessEvents).countDocuments()).toBe(before);
  });

  it("is backed by the validator: the stored rule refuses an object-id group ref and a group subject", async () => {
    const events = clientFrom("MONGODB_ACCESS_LOG_URL")
      .db(db.name)
      .collection<Document>(collections.accessEvents);
    const base = {
      at: new Date(),
      viewer: { personId: hrMember.person._id, authUserId: hrMember.authUserId, role: "hr" },
      requestId,
    };
    for (const wrong of [
      { what: "question_group", ref: report.person._id, subjectPersonId: null },
      { what: "question_group", ref: groupId, subjectPersonId: report.person._id },
      { what: "request", ref: requestRef, subjectPersonId: null },
    ]) {
      await expect(
        events.insertOne({ _id: randomUUID() as never, ...base, ...wrong }),
      ).rejects.toMatchObject({ code: 121 });
    }
  });
});

describe("the access log's time limit", () => {
  /** A client as the access log's user, whose insert does what `insert` says. */
  const clientWhose = (insert: () => Promise<unknown>) =>
    ({
      options: { credentials: { username: accessLogUser, source: "hr" } },
      db: () => ({ collection: () => ({ insertOne: insert }) }),
    }) as never;
  const viewer = {
    personId: "64b7f0c2a1b2c3d4e5f60718",
    authUserId: "00000000-0000-4000-8000-000000000718",
    role: "hr" as const,
  };
  const opening = (log: ReturnType<typeof createAccessLog>) =>
    log.recordAccess(viewer, "person", viewer.personId, viewer.personId, {
      requestId: "00000000-0000-4000-8000-00000000f003",
    });

  it("is two seconds, so a slow log can't hold up the page that records", () => {
    expect(recordLimitMs).toBe(2_000);
  });

  it("fails an insert that never resolves once the limit passes", async () => {
    const log = createAccessLog({
      client: clientWhose(() => new Promise(() => {})),
      database: "hr",
      limitMs: 50,
    });
    const started = Date.now();
    const error = await opening(log).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(AccessLogTimeout);
    expect(failureName(error)).toBe("AccessLogTimeout");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("fails at the limit, and handles an insert that rejects after it", async () => {
    // Vitest fails the run on an unhandled rejection, so the late one must be caught inside.
    let rejectedLate = false;
    const log = createAccessLog({
      client: clientWhose(
        () =>
          new Promise((_, reject) =>
            setTimeout(() => {
              rejectedLate = true;
              reject(new Error("late"));
            }, 100),
          ),
      ),
      database: "hr",
      limitMs: 20,
    });
    await expect(opening(log)).rejects.toBeInstanceOf(AccessLogTimeout);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(rejectedLate).toBe(true);
  });

  it("waits for an insert that lands within the limit, and clears the timer it set", async () => {
    const set = vi.spyOn(globalThis, "setTimeout");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    try {
      const log = createAccessLog({
        client: clientWhose(async () => ({ acknowledged: true })),
        database: "hr",
        limitMs: 1_000,
      });
      await expect(opening(log)).resolves.toBeUndefined();
      // The log's own timer: the one set with its limit, and that one cleared.
      const index = set.mock.calls.findIndex(([, delay]) => delay === 1_000);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(cleared).toHaveBeenCalledWith(set.mock.results[index]!.value);
    } finally {
      set.mockRestore();
      cleared.mockRestore();
    }
  });

  it("refuses an unknown kind before any insert", async () => {
    const insert = vi.fn(async () => ({ acknowledged: true }));
    const log = createAccessLog({ client: clientWhose(insert), database: "hr" });
    await expect(
      log.recordAccess(viewer, "faq" as never, viewer.personId, viewer.personId, {
        requestId: "00000000-0000-4000-8000-00000000f004",
      }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(insert).not.toHaveBeenCalled();
  });

  it("names a missing connection string apart from an outage", () => {
    expect(failureName(new Error("MONGODB_ACCESS_LOG_URL must be set."))).toBe("Error");
    expect(failureName(new AccessLogTimeout())).toBe("AccessLogTimeout");
  });
});

describe("coverage", () => {
  const projectRoot = process.cwd();
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sources(path);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
        ? [relative(projectRoot, path).split(sep).join("/")]
        : [];
    });
  const files = sources(join(projectRoot, "src"));
  const read = (path: string) => readFileSync(join(projectRoot, path), "utf8");

  /**
   * The four reads that record an opening, by the module that defines each; null until its task
   * builds it. Each task that builds one names its module here, and the checks below then hold it.
   */
  const recordingReads: Record<string, string | null> = {
    openPersonRecord: "src/lib/data/access/people.ts",
    openRequestAnswers: "src/lib/data/access/approvals.ts",
    openGroupQuestions: "src/lib/data/access/questions.ts",
    openSuggestion: "src/lib/data/access/suggestions.ts",
  };

  /**
   * A module whose reads record through one unexported helper: that helper holds the module's only
   * recordAccess call, and only the named functions call it.
   */
  const recordingHelpers: Record<string, { helper: string; callers: string[] }> = {
    "src/lib/data/access/approvals.ts": {
      helper: "recordRequestOpening",
      callers: ["openRequestAnswers", "recordDecisionRead"],
    },
    "src/lib/data/access/suggestions.ts": {
      helper: "recordSuggestionOpening",
      callers: ["openSuggestion", "recordSuggestionDecisionRead"],
    },
  };

  /** The decide wrappers, which refuse a decision whose reading can't be recorded. */
  const decisionWrappers = {
    module: "src/lib/data/access/request-changes.ts",
    helper: "refuseUnrecorded",
    callers: ["decideManagerStep", "decideHrStep"],
    others: ["withdrawRequest", "skipManagerStep", "closeRequest"],
  };

  /** The body of `name`, a function of `source`, up to the next top-level item. */
  function bodyOf(source: string, name: string): string | null {
    const start = source.search(new RegExp(`(export )?async function ${name}\\(`));
    if (start < 0) return null;
    const rest = source.slice(start);
    const end = rest.slice(1).search(/\n(export |function |const |type |\/\*\*)/);
    return end < 0 ? rest : rest.slice(0, end + 1);
  }
  const calls = (text: string, name: string) =>
    text.match(new RegExp(`\\b${name}\\(`, "g"))?.length ?? 0;

  it("names the four reads, and each that exists records its opening", () => {
    for (const [name, module] of Object.entries(recordingReads)) {
      const defining = files.filter((path) =>
        new RegExp(`export async function ${name}\\(`).test(read(path)),
      );
      if (module === null) {
        expect(defining, name).toEqual([]);
        continue;
      }
      expect(defining, name).toEqual([module]);
      const helper = recordingHelpers[module]?.helper;
      expect(bodyOf(read(module), name), name).toMatch(
        helper ? new RegExp(`await ${helper}\\(`) : /accessLog\(\)\.recordAccess\(/,
      );
    }
  });

  it("records only from those reads, or their module's one helper", () => {
    const calling = files.filter(
      (path) =>
        path !== "src/lib/data/internal/privileged/access-log.ts" &&
        /recordAccess\(/.test(read(path)),
    );
    for (const path of calling) {
      const source = read(path);
      const helper = recordingHelpers[path];
      const allowed = helper
        ? (bodyOf(source, helper.helper) ?? "")
        : Object.entries(recordingReads)
            .filter(([, module]) => module === path)
            .map(([name]) => bodyOf(source, name) ?? "")
            .join("\n");
      expect(calls(source, "recordAccess"), path).toBe(calls(allowed, "recordAccess"));
    }
    expect(calling.sort()).toEqual(
      [
        "src/lib/data/access/approvals.ts",
        "src/lib/data/access/people.ts",
        "src/lib/data/access/questions.ts",
        "src/lib/data/access/suggestions.ts",
      ].sort(),
    );
    for (const [module, { helper, callers }] of Object.entries(recordingHelpers)) {
      const source = read(module);
      expect(source, helper).not.toMatch(new RegExp(`export async function ${helper}\\(`));
      // Its definition, and one call from each named function.
      expect(calls(source, helper), helper).toBe(callers.length + 1);
      for (const caller of callers) {
        expect(calls(bodyOf(source, caller) ?? "", helper), caller).toBe(1);
      }
    }
  });

  it("records a decision's read before the decision, only where the decider may read it", () => {
    const source = read(decisionWrappers.module);
    for (const name of decisionWrappers.callers) {
      const body = bodyOf(source, name) ?? "";
      const recorded = body.indexOf(`await ${decisionWrappers.helper}(`);
      expect(recorded, name).toBeGreaterThan(0);
      expect(recorded, name).toBeLessThan(body.indexOf("requestService()"));
    }
    for (const name of decisionWrappers.others) {
      expect(bodyOf(source, name), name).not.toMatch(new RegExp(decisionWrappers.helper));
    }
    expect(bodyOf(source, decisionWrappers.helper)).toMatch(/recordDecisionRead\(/);
    // The decision's read gives back how the recording went, never the request or its answers.
    const approvals = read("src/lib/data/access/approvals.ts");
    const decisionRead = bodyOf(approvals, "recordDecisionRead") ?? "";
    expect(decisionRead.match(/return [^;]*;/g)).toEqual([
      'return { opening: "not_visible" };',
      expect.stringMatching(/^return \{ opening: \(await recordRequestOpening\(/),
    ]);
    expect(
      files.filter(
        (path) =>
          path !== "src/lib/data/access/approvals.ts" &&
          calls(read(path), "recordDecisionRead") > 0,
      ),
    ).toEqual([decisionWrappers.module]);
  });

  it("records a suggestion decision's read before the decision, only where HR may see it", () => {
    const wrappers = "src/lib/data/access/suggestion-changes.ts";
    const source = read(wrappers);
    for (const name of ["approveSuggestion", "rejectSuggestion"]) {
      const body = bodyOf(source, name) ?? "";
      const recorded = body.indexOf("await refuseUnrecorded(");
      expect(recorded, name).toBeGreaterThan(0);
      expect(recorded, name).toBeLessThan(body.indexOf("contentService()"));
    }
    for (const name of ["suggestChange", "withdrawSuggestion"]) {
      expect(bodyOf(source, name), name).not.toMatch(/refuseUnrecorded/);
    }
    expect(bodyOf(source, "refuseUnrecorded")).toMatch(/recordSuggestionDecisionRead\(/);
    // The decision's read gives back how the recording went, never the suggestion or its words.
    const suggestions = read("src/lib/data/access/suggestions.ts");
    const decisionRead = bodyOf(suggestions, "recordSuggestionDecisionRead") ?? "";
    expect(decisionRead.match(/return [^;]*;/g)).toEqual([
      'return { opening: "not_visible" };',
      'return { opening: "not_visible" };',
      'return { opening: "not_visible" };',
      'return { opening: recorded ? "recorded" : "hidden" };',
    ]);
    expect(decisionRead).not.toMatch(/faqSuggestionTexts|readForDecision/);
    expect(
      files.filter(
        (path) =>
          path !== "src/lib/data/access/suggestions.ts" &&
          calls(read(path), "recordSuggestionDecisionRead") > 0,
      ),
    ).toEqual([wrappers]);
  });

  it("returns a suggestion's words only through openSuggestion, or HR's note to its sender", () => {
    const naming = files.filter(
      (path) =>
        path.startsWith("src/lib/data/access/") &&
        /collections\.faqSuggestionTexts\b/.test(read(path)),
    );
    expect(naming).toEqual(["src/lib/data/access/suggestions.ts"]);
    const count = (text: string) => text.match(/collections\.faqSuggestionTexts\b/g)?.length ?? 0;
    const suggestions = read("src/lib/data/access/suggestions.ts");
    const own = bodyOf(suggestions, "mySuggestions") ?? "";
    const forDecision = bodyOf(suggestions, "readForDecision") ?? "";
    expect(count(own) + count(forDecision)).toBe(count(suggestions));
    expect(count(forDecision)).toBe(1);
    // The sender's list reads HR's note alone, for the viewer's own suggestions.
    expect(own).toMatch(/projection: \{ decisionNote: 1 \}/);
    expect(own).toMatch(/\{ authUserId: caps\.authUserId \}/);
    expect(suggestions).not.toMatch(
      /export async function (readForDecision|suggestionForDecision)/,
    );
    expect(calls(suggestions, "readForDecision")).toBe(2); // its definition and one call
    expect(calls(bodyOf(suggestions, "openSuggestion") ?? "", "readForDecision")).toBe(1);
  });

  it("returns a request's answers only through openRequestAnswers, or to the requester", () => {
    const naming = files.filter(
      (path) =>
        path.startsWith("src/lib/data/access/") && /collections\.requestAnswers\b/.test(read(path)),
    );
    expect(naming.sort()).toEqual(
      ["src/lib/data/access/approvals.ts", "src/lib/data/access/requests.ts"].sort(),
    );
    const count = (text: string) => text.match(/collections\.requestAnswers\b/g)?.length ?? 0;
    // approvals: read only in the unexported readForDecision, which only the two recording reads call.
    const approvals = read("src/lib/data/access/approvals.ts");
    expect(count(bodyOf(approvals, "readForDecision") ?? "")).toBe(count(approvals));
    expect(approvals).not.toMatch(/export async function readForDecision/);
    expect(calls(approvals, "readForDecision")).toBe(3); // its definition and two calls
    for (const caller of ["openRequestAnswers", "recordDecisionRead"]) {
      expect(calls(bodyOf(approvals, caller) ?? "", "readForDecision"), caller).toBe(1);
    }
    // requests: read only in getMyRequest, for a request the viewer submitted.
    const requests = read("src/lib/data/access/requests.ts");
    const own = bodyOf(requests, "getMyRequest") ?? "";
    expect(count(own)).toBe(count(requests));
    expect(own).toMatch(/requesterId: caps\.authUserId/);
  });

  it("lets no decision page read a request but through openRequestAnswers", () => {
    for (const page of [
      "src/app/(employee)/approvals/[id]/page.tsx",
      "src/app/admin/requests/[id]/page.tsx",
    ]) {
      expect(read(page), page).toMatch(/openRequestAnswers\(capabilities, id\)/);
      expect(read(page), page).toMatch(
        /<AnswersHidden\s+shown=\{request\.answersHidden !== null\}/,
      );
    }
    expect(read("src/lib/data/access/approvals.ts")).not.toMatch(
      /export async function requestForDecision/,
    );
  });

  it("opens the record on every page under admin/people/[id] that shows it, and nowhere else", () => {
    const personPages = files.filter(
      (path) => path.startsWith("src/app/admin/people/[id]/") && path.endsWith("/page.tsx"),
    );
    expect(personPages.sort()).toEqual(
      [
        "src/app/admin/people/[id]/page.tsx",
        "src/app/admin/people/[id]/team/page.tsx",
        "src/app/admin/people/[id]/history/page.tsx",
        "src/app/admin/people/[id]/account/page.tsx",
        "src/app/admin/people/[id]/status/page.tsx",
        "src/app/admin/people/[id]/edit/details/page.tsx",
        "src/app/admin/people/[id]/edit/leave/page.tsx",
        "src/app/admin/people/[id]/edit/organisation/page.tsx",
      ].sort(),
    );
    for (const page of personPages) {
      const source = read(page);
      expect(source, page).toMatch(/openPersonRecord\(capabilities, id\)/);
      // The subject is never read through getPerson; other people (a manager) may be.
      expect(source, page).not.toMatch(/getPerson\(capabilities, id\)/);
      expect(source, page).toMatch(/<RecordingDown shown=\{recordingDown\} \/>/);
    }
    const opening = files.filter((path) => /openPersonRecord\(/.test(read(path)));
    expect(opening.filter((path) => !personPages.includes(path))).toEqual([
      "src/lib/data/access/people.ts",
    ]);
  });

  /** Each `<Link …>` opening tag in a source, up to its closing `>` outside any `{…}`. */
  function linkTags(source: string): string[] {
    const tags: string[] = [];
    for (let at = source.indexOf("<Link"); at >= 0; at = source.indexOf("<Link", at + 1)) {
      let depth = 0;
      let end = at;
      for (; end < source.length; end += 1) {
        const char = source[end];
        if (char === "{") depth += 1;
        else if (char === "}") depth -= 1;
        else if (char === ">" && depth === 0) break;
      }
      tags.push(source.slice(at, end + 1));
    }
    return tags;
  }
  const toPeople = /admin\/people|personPath|personPage/;

  it("opens a record only when someone follows a link: no person link is prefetched", () => {
    // A plain <a> never prefetches; a Next <Link> does unless told not to, which would record an
    // opening for a link merely scrolled into view or hovered.
    const prefetched = files.flatMap((path) =>
      linkTags(read(path))
        .filter((tag) => toPeople.test(tag) && !/prefetch=\{false\}/.test(tag))
        .map((tag) => `${path}: ${tag}`),
    );
    expect(prefetched).toEqual([]);
    expect(files.filter((path) => /\.prefetch\(/.test(read(path)))).toEqual([]);
    // The scan sees the person links that exist today.
    expect(
      files.filter((path) => linkTags(read(path)).some((tag) => toPeople.test(tag))).length,
    ).toBeGreaterThan(0);
  });

  it("finds a person link without prefetch={false} (mutation proof)", () => {
    const tags = linkTags(
      'x <Link href={`/admin/people/${id}`} onClick={() => a > b}>A</Link> <Link href="/faq">F</Link>',
    );
    expect(tags).toEqual([
      "<Link href={`/admin/people/${id}`} onClick={() => a > b}>",
      '<Link href="/faq">',
    ]);
    expect(
      tags.filter((tag) => toPeople.test(tag) && !/prefetch=\{false\}/.test(tag)),
    ).toHaveLength(1);
  });

  it("never records the requester's own request page: their own data is nobody else's", () => {
    const own = "src/app/(employee)/requests/[id]/page.tsx";
    const source = read(own);
    expect(source).not.toMatch(/recordAccess|accessLog|open(PersonRecord|RequestAnswers)\(/);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
