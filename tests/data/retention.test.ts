import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  createRequestService,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";
import {
  assertRetentionClient,
  clockMarginMs,
  clockRefusedLine,
  keptUntil,
  retentionUser,
  readServerTime,
  runRetention,
  runRetentionCommand,
} from "@/lib/data/internal/retention";
import { reconcileRequests, runReconcileCommand } from "@/lib/data/internal/reconcile-requests";
import { userNames } from "@/lib/data/internal/setup";

import { addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import {
  as,
  expectReconciled,
  http,
  recording,
  type Call,
  publish,
  requestOf,
  type Member,
  type Published,
} from "./request-fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * The retention command on the real server, as the retention user: it dates the answers and notes
 * of ended requests from their decisions, a leaver's at once, and removes leftover drafts. It
 * writes nothing else, which a recording of every call it makes holds, since the database can't
 * limit an update to one field.
 */

let db: TestDatabase;
let root: Db;
let retention: Db;
let org: Org;
let service: RequestService;
let managerFirst: Published;
let hrOnly: Published;
let boss: Member;
let hrOne: Member;
let leaver: Member;

const start = new Date("2027-03-01T09:00:00Z");
const clock = { at: start };
const minutes = (n: number) => new Date(start.getTime() + n * 60_000);
/** The command's clock: later than now, so a draft expired by then is one the TTL hasn't reached. */
const now = new Date(Date.now() + 86_400_000);
/** The server's clock as these runs see it: the made-up `now`, which the clock check compares. */
const serverTime = async () => now;

const ids = {} as Record<
  | "approved"
  | "rejected"
  | "withdrawn"
  | "closed"
  | "pending"
  | "disagreeing"
  | "left"
  | "leftPending",
  string
>;
const ended = {} as Record<string, Date>;

const at = async <T>(minute: number, work: () => Promise<T>) => {
  clock.at = minutes(minute);
  try {
    return await work();
  } finally {
    clock.at = start;
  }
};
const step = (requestId: string, version: number, stepIndex: number, kind: "manager" | "hr") => ({
  requestId,
  version,
  stepIndex,
  stepKind: kind,
});

/** Everything the command could touch, to compare before and after. */
async function snapshot() {
  const all = (name: string) => root.collection(name).find({}).sort({ _id: 1 }).toArray();
  return {
    answers: await all(collections.requestAnswers),
    notes: await all(collections.requestNotes),
    drafts: await all(collections.requestDrafts),
    requests: await all(collections.requests),
    records: await all(collections.requestRecords),
    decisions: await all(collections.requestDecisions),
    people: await all(collections.people),
    memberships: await all(collections.memberships),
  };
}

const expiryOf = async (name: string, filter: Document) =>
  (await root.collection<Document>(name).findOne(filter))?.expiresAt as Date | undefined;
const answersExpiry = (requestId: string) =>
  expiryOf(collections.requestAnswers, { _id: requestId });
const noteExpiries = async (requestId: string) =>
  (await root.collection<Document>(collections.requestNotes).find({ requestId }).toArray()).map(
    (note) => note.expiresAt as Date | undefined,
  );

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const requestsDb = await db.as("requests");
  retention = await db.as("retention");
  org = await addOrg(root);
  service = createRequestService({
    client: requestsDb.client,
    database: db.name,
    now: () => clock.at,
  });
  boss = await addMember(root, org, { role: "manager" });
  hrOne = await addMember(root, org, { role: "hr", permissions: [] });
  managerFirst = await publish(root, org, start);
  hrOnly = await publish(root, org, start, true);
  const employee = await addMember(root, org, {}, { managerId: boss.person._id });
  leaver = await addMember(root, org, {}, { managerId: boss.person._id });
  const submit = (member: Member, form: Published) => requestOf(service, root, member, form);
  const reason = (text: string) => ({ reason: text, requestId: "r" });

  // Approved at minute 20, after its manager approved at 10 with a note.
  ids.approved = await submit(employee, managerFirst);
  await at(10, () =>
    service.decideManagerStep(
      as(boss),
      { ...step(ids.approved, 1, 0, "manager"), outcome: "approved" },
      { note: "Fine by me.", ...http },
    ),
  );
  await at(20, () =>
    service.decideHrStep(
      as(hrOne),
      { ...step(ids.approved, 2, 1, "hr"), outcome: "approved" },
      http,
    ),
  );
  ended[ids.approved] = minutes(20);

  ids.rejected = await submit(employee, hrOnly);
  await at(30, () =>
    service.decideHrStep(
      as(hrOne),
      { ...step(ids.rejected, 1, 0, "hr"), outcome: "rejected" },
      { note: "Use the new form.", ...http },
    ),
  );
  ended[ids.rejected] = minutes(30);

  ids.withdrawn = await submit(employee, managerFirst);
  await at(40, () =>
    service.withdraw(as(employee), { requestId: ids.withdrawn, version: 1 }, http),
  );
  ended[ids.withdrawn] = minutes(40);

  ids.closed = await submit(employee, managerFirst);
  await at(50, () =>
    service.closeRequest(as(hrOne), step(ids.closed, 1, 0, "manager"), reason("Duplicate.")),
  );
  ended[ids.closed] = minutes(50);

  ids.disagreeing = await submit(employee, managerFirst);
  await at(55, () =>
    service.closeRequest(as(hrOne), step(ids.disagreeing, 1, 0, "manager"), reason("Duplicate.")),
  );

  ids.pending = await submit(employee, managerFirst);

  // The leaver: one ended request, one pending, and a draft; then their record is anonymised.
  ids.left = await submit(leaver, managerFirst);
  await at(60, () => service.withdraw(as(leaver), { requestId: ids.left, version: 1 }, http));
  ids.leftPending = await submit(leaver, hrOnly);
  await service.saveDraft(as(leaver), {
    formId: managerFirst.formId,
    formVersionId: managerFirst.versionId,
    values: {},
    version: null,
  });
  await root.collection(collections.people).updateOne({ _id: leaver.person._id } as Document, {
    $set: { employmentStatus: "terminated", leftOn: start, anonymisedAt: start },
    $unset: { name: "", workEmail: "", authUserId: "" },
  });

  // A live draft stays; one past its expiry, which the TTL hasn't reached yet, goes.
  for (const form of [managerFirst, hrOnly]) {
    await service.saveDraft(as(employee), {
      formId: form.formId,
      formVersionId: form.versionId,
      values: {},
      version: null,
    });
  }
  await root
    .collection(collections.requestDrafts)
    .updateOne({ ownerId: employee.authUserId, formId: hrOnlyFormId() } as Document, {
      $set: { expiresAt: new Date(Date.now() + 3_600_000) },
    });

  // finalAt is not believed: the end comes from the decisions.
  await root
    .collection(collections.requests)
    .updateOne({ _id: ids.approved } as Document, { $set: { finalAt: new Date("2030-01-01") } });
  // A later date already set is lowered; an earlier one is never raised.
  await root
    .collection(collections.requestAnswers)
    .updateOne({ _id: ids.rejected } as Document, { $set: { expiresAt: new Date("2040-01-01") } });
  await root.collection(collections.requestAnswers).updateOne({ _id: ids.withdrawn } as Document, {
    $set: { expiresAt: new Date("2027-04-01T00:00:00Z") },
  });
  // A request whose state says rejected while its decisions show it closed is left alone. The
  // reconciliation check sees it too, so it is put back after these tests.
  await root
    .collection(collections.requests)
    .updateOne({ _id: ids.disagreeing } as Document, { $set: { state: "rejected" } });
}, 180_000);

function hrOnlyFormId() {
  const ObjectIdClass = (org.newId() as object).constructor as new (hex: string) => unknown;
  return new ObjectIdClass(hrOnly.formId);
}

afterAll(async () => {
  if (root) {
    await root
      .collection(collections.requests)
      .updateOne({ _id: ids.disagreeing } as Document, { $set: { state: "closed" } });
    await expectReconciled(await db.as("admin"));
  }
  await db?.drop();
});

describe("the retention command", () => {
  it("writes nothing in a dry run, and reports what it would do", async () => {
    const before = await snapshot();
    const calls: Call[] = [];
    const report = await runRetention(recording(retention, calls), {
      apply: false,
      now,
      serverTime,
    });
    expect(calls).toEqual([]);
    expect(await snapshot()).toEqual(before);
    // approved: answers and the manager's note; rejected: answers and note; closed: answers and
    // reason; the leaver's withdrawn answers. The withdrawn answers already expire earlier.
    expect(report).toEqual({
      dated: 7,
      disagreeing: 1,
      draftsRemoved: 2,
      eventsRemoved: 0,
      refusedPlaces: 0,
    });
  });

  it("only dates answers and notes and removes drafts, every write recorded", async () => {
    const before = await snapshot();
    const calls: Call[] = [];
    const report = await runRetention(recording(retention, calls), {
      apply: true,
      now,
      serverTime,
    });
    expect(report).toEqual({
      dated: 7,
      disagreeing: 1,
      draftsRemoved: 2,
      eventsRemoved: 0,
      refusedPlaces: 0,
    });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      if (call.method === "deleteMany") {
        expect(call.collection).toBe(collections.requestDrafts);
        continue;
      }
      expect(["updateOne", "updateMany"]).toContain(call.method);
      expect([collections.requestAnswers, collections.requestNotes]).toContain(call.collection);
      const update = call.args[1] as Document;
      expect(Object.keys(update)).toEqual(["$set"]);
      expect(Object.keys(update.$set as Document)).toEqual(["expiresAt"]);
      expect((update.$set as Document).expiresAt).toBeInstanceOf(Date);
      expect(call.args).toHaveLength(2);
    }
    // The outline, decisions, requests, people and memberships are as they were.
    const after = await snapshot();
    for (const name of ["requests", "records", "decisions", "people", "memberships"] as const) {
      expect(after[name], name).toEqual(before[name]);
    }
  });

  it("dated each ended request's answers and notes at its final decision plus twelve months", async () => {
    for (const id of [ids.approved, ids.rejected, ids.closed]) {
      const due = keptUntil(ended[id]!);
      expect(await answersExpiry(id)).toEqual(due);
      expect(await noteExpiries(id)).toEqual((await noteExpiries(id)).map(() => due));
    }
    expect(keptUntil(ended[ids.approved]!)).toEqual(new Date("2028-03-01T09:20:00Z"));
    // finalAt said 2030, and the rejected answers said 2040: neither was believed or kept.
    expect(await noteExpiries(ids.approved)).toHaveLength(1);
    // An earlier date stays.
    expect(await answersExpiry(ids.withdrawn)).toEqual(new Date("2027-04-01T00:00:00Z"));
  });

  it("dated a leaver's ended request at once, and left pending and disagreeing ones undated", async () => {
    expect(await answersExpiry(ids.left)).toEqual(now);
    for (const id of [ids.leftPending, ids.pending, ids.disagreeing]) {
      expect(await answersExpiry(id), id).toBeUndefined();
    }
    expect(await noteExpiries(ids.disagreeing)).toEqual([undefined]);
  });

  it("removed the expired draft and the leaver's, and kept the live one", async () => {
    const drafts = await root.collection<Document>(collections.requestDrafts).find({}).toArray();
    expect(drafts.map((draft) => [draft.ownerId, String(draft.formId)])).toEqual([
      [expect.any(String), managerFirst.formId],
    ]);
    expect(drafts[0]!.ownerId).not.toBe(leaver.authUserId);
  });

  it("changes nothing on a second run", async () => {
    const before = await snapshot();
    expect(await runRetention(retention, { apply: true, now, serverTime })).toEqual({
      dated: 0,
      disagreeing: 1,
      draftsRemoved: 0,
      eventsRemoved: 0,
      refusedPlaces: 0,
    });
    expect(await snapshot()).toEqual(before);
  });

  it("prints only counts and fixed words on a real run, dry or applied", async () => {
    const counts =
      /^(Dated|Would date) \d+ answer and note documents; (removed|would remove) \d+ leftover drafts; (removed|would remove) \d+ outbox events; \d+ ended requests disagree with their decisions and were left alone; \d+ notifier places are newer than its check-in and were not believed\.$/;
    for (const apply of [false, true]) {
      const lines: string[] = [];
      const clean = await runRetentionCommand(retention.client, db.name, {
        apply,
        now,
        serverTime,
        print: (line) => lines.push(line),
      });
      expect(clean).toBe(false);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(counts);
    }
  });

  it("prints the reconciliation check's lines: request ids and fixed problems only", async () => {
    const admin = await db.as("admin");
    const lines: string[] = [];
    expect(await runReconcileCommand(admin.client, db.name, (line) => lines.push(line))).toBe(
      false,
    );
    expect(lines).toEqual([
      `${ids.disagreeing}: its decisions don't show it rejected`,
      "1 problems found.",
    ]);
  });

  it("refuses any client but the retention user, which is the user setup makes", async () => {
    expect(retentionUser).toBe(userNames.retention);
    expect(() => assertRetentionClient(retention.client, db.name)).not.toThrow();
    for (const other of [await db.as("requests"), await db.as("admin")]) {
      expect(() => assertRetentionClient(other.client, db.name)).toThrow(/retention user/);
    }
    expect(() => assertRetentionClient(retention.client, "another")).toThrow(/retention user/);
  });

  it("records a database command and an aggregation that writes its result", async () => {
    const calls: Call[] = [];
    const watched = recording(await db.as("admin"), calls);
    await watched.command({ ping: 1 });
    await watched
      .collection(collections.requests)
      .aggregate([{ $match: {} }])
      .toArray();
    // Recorded before it is sent; the migration user may not run it anyway.
    const pipeline = [{ $match: { _id: null } }, { $out: "recordingCheck" }];
    await expect(
      watched.collection(collections.requests).aggregate(pipeline).toArray(),
    ).rejects.toThrow(/not authorized/);
    expect(calls.map(({ collection, method }) => [collection, method])).toEqual([
      [null, "command"],
      [collections.requests, "aggregate"],
    ]);
  });

  it("runs the reconciliation check without a write call", async () => {
    const calls: Call[] = [];
    const problems = await reconcileRequests(recording(await db.as("admin"), calls));
    // The one request whose decisions disagree with its state, made so above.
    expect(problems.map(({ problem }) => problem)).toEqual([
      "its decisions don't show it rejected",
    ]);
    expect(calls).toEqual([]);
  });

  it("holds no write but expiry dates, removals and the removal mark in its source", () => {
    const source = readFileSync(join(process.cwd(), "src/lib/data/internal/retention.ts"), "utf8");
    expect(source).not.toMatch(
      /\.(insert\w*|replace\w*|deleteOne|findOneAnd\w+|bulkWrite|initialize\w*BulkOp|drop\w*|rename\w*|create\w*Index\w*|createCollection|command|runCursorCommand|admin)\(/,
    );
    // No aggregation writes its result.
    expect(source).not.toMatch(/\$merge|\$out\b/);
    // Drafts, and outbox events by the ids of a page just read.
    expect(source.match(/\.deleteMany\(/g)).toHaveLength(2);
    expect(source).toMatch(/collection\(collections\.requestDrafts\)\s*\.deleteMany\(/);
    expect(source).toMatch(
      /events\.deleteMany\(\{ _id: \{ \$in: page\.map\(\(event\) => event\._id\) \} \}\)/,
    );
    expect(source.match(/\$set:/g)).toHaveLength(2);
    expect(source.match(/\$set: \{ expiresAt: target \}/g)).toHaveLength(2);
    // The removal mark only ever rises.
    expect(source.match(/\$max:/g)).toHaveLength(1);
    expect(source).toMatch(/collection\(collections\.retentionState\)\s*\.updateOne\(/);
    expect(source).toMatch(/\{ \$max: \{ removedUpTo: page\.at\(-1\)!\.at as Date \} \}/);
    expect(source).not.toMatch(/\$(unset|inc|push|pull|rename|setOnInsert|min)\b/);
  });

  it("lowers the 1 March date a 29 February ending once had to 28 February", async () => {
    // Ended on 29 February, with its answers and note dated by the old rule, a day late.
    const asker = await addMember(root, org, {}, { managerId: boss.person._id });
    const requestId = await requestOf(service, root, asker, hrOnly);
    clock.at = new Date("2028-02-29T15:30:00Z");
    try {
      await service.decideHrStep(
        as(hrOne),
        { ...step(requestId, 1, 0, "hr"), outcome: "approved" },
        { note: "Approved.", ...http },
      );
    } finally {
      clock.at = start;
    }
    const dayLate = { $set: { expiresAt: new Date("2029-03-01T15:30:00Z") } };
    await root
      .collection(collections.requestAnswers)
      .updateOne({ _id: requestId } as Document, dayLate);
    await root.collection(collections.requestNotes).updateMany({ requestId } as Document, dayLate);

    expect(await runRetention(retention, { apply: true, now, serverTime })).toMatchObject({
      dated: 2,
    });
    const kept = new Date("2029-02-28T15:30:00Z");
    expect(await answersExpiry(requestId)).toEqual(kept);
    expect(await noteExpiries(requestId)).toEqual([kept]);
  });
});

describe("the server's clock", () => {
  // Every step counts from the command's `now`: a host clock ahead of the server's would date
  // answers, remove drafts and remove outbox events early. Off by more than a minute either way,
  // or with the server's time unreadable, the run does nothing at all; once the clock is right, a
  // run does the whole job.
  const dayMs = 86_400_000;
  const daysBefore = (days: number) => new Date(now.getTime() - days * dayMs);
  // The seeded events' request; the request service adds events of its own for the requests here.
  const seededRef = "00000000-0000-4000-8000-0000000000b1";
  const outboxNames = [
    collections.requestEvents,
    collections.notifierState,
    collections.retentionState,
  ] as const;

  /**
   * A leaver's ended request, a live member's draft past its expiry, and two old request events
   * (one past the ceiling, one passed and past its period, with a fresh place). With `serverNow`,
   * also a draft due to expire 30 days after the server's time: live, though a `now` far enough
   * ahead would count it expired.
   */
  async function seeded(serverNow?: Date) {
    await root.collection(collections.notifierState).insertOne({
      _id: "requestEvents",
      resumeToken: null,
      startAt: daysBefore(1),
      passedAt: daysBefore(1),
      checkedAt: now,
    } as Document);
    await root.collection(collections.requestEvents).insertMany(
      [400, 100].map((days) => ({
        _id: org.newId(),
        requestRef: seededRef,
        kind: "submitted",
        at: daysBefore(days),
      })) as Document[],
    );
    const gone = await addMember(root, org, {}, { managerId: boss.person._id });
    const requestId = await requestOf(service, root, gone, managerFirst);
    await service.withdraw(as(gone), { requestId, version: 1 }, http);
    await root.collection(collections.people).updateOne({ _id: gone.person._id } as Document, {
      $set: { employmentStatus: "terminated", leftOn: start, anonymisedAt: start },
      $unset: { name: "", workEmail: "", authUserId: "" },
    });
    const staying = await addMember(root, org, {}, { managerId: boss.person._id });
    await service.saveDraft(as(staying), {
      formId: managerFirst.formId,
      formVersionId: managerFirst.versionId,
      values: {},
      version: null,
    });
    await root
      .collection(collections.requestDrafts)
      .updateOne({ ownerId: staying.authUserId } as Document, {
        $set: { expiresAt: new Date(Date.now() + 3_600_000) },
      });
    let liveDraftOwner: string | undefined;
    if (serverNow) {
      const other = await addMember(root, org, {}, { managerId: boss.person._id });
      await service.saveDraft(as(other), {
        formId: managerFirst.formId,
        formVersionId: managerFirst.versionId,
        values: {},
        version: null,
      });
      await root
        .collection(collections.requestDrafts)
        .updateOne({ ownerId: other.authUserId } as Document, {
          $set: { expiresAt: new Date(serverNow.getTime() + 30 * dayMs) },
        });
      liveDraftOwner = other.authUserId;
    }
    return { requestId, draftOwner: staying.authUserId, liveDraftOwner };
  }

  /** One run, with the server's clock `offsetMs` from `now`, or unreadable. */
  async function runWith(offsetMs: number | null, apply = true) {
    const lines: string[] = [];
    const clean = await runRetentionCommand(retention.client, db.name, {
      apply,
      now,
      serverTime: async () => (offsetMs === null ? null : new Date(now.getTime() + offsetMs)),
      print: (line) => lines.push(line),
    });
    return { clean, lines };
  }

  const eventsLeft = () =>
    root.collection(collections.requestEvents).countDocuments({ requestRef: seededRef });
  const mark = () =>
    root
      .collection<Document>(collections.retentionState)
      .findOne({ _id: "requestEvents" as never });
  const draftsOf = (owner: string) =>
    root.collection(collections.requestDrafts).countDocuments({ ownerId: owner });

  /** Nothing the run could do has been done. */
  async function expectUntouched({ requestId, draftOwner }: Awaited<ReturnType<typeof seeded>>) {
    expect(await answersExpiry(requestId)).toBeUndefined();
    expect(await noteExpiries(requestId)).toEqual(
      (await noteExpiries(requestId)).map(() => undefined),
    );
    expect(await draftsOf(draftOwner)).toBe(1);
    expect(await eventsLeft()).toBe(2);
    expect(await mark()).toBeNull();
  }

  /** All of it has been done. */
  async function expectHandled({ requestId, draftOwner }: Awaited<ReturnType<typeof seeded>>) {
    expect(await answersExpiry(requestId)).toEqual(now);
    expect(await draftsOf(draftOwner)).toBe(0);
    expect(await eventsLeft()).toBe(0);
    expect((await mark())?.removedUpTo).toEqual(daysBefore(100));
  }

  afterEach(async () => {
    for (const name of outboxNames) await root.collection(name).deleteMany({});
  });

  it.each([
    ["two days ahead of the server's", -2 * dayMs],
    ["a year ahead of the server's", -365 * dayMs],
    ["a day behind the server's", dayMs],
    ["just over a minute ahead of the server's", -(clockMarginMs + 1_000)],
    ["just over a minute behind the server's", clockMarginMs + 1_000],
    ["set while the server's time can't be read", null],
  ])(
    "with the host's clock %s, does nothing, again on a repeat, and a run with the clock right does it all",
    async (_case, offsetMs) => {
      const seed = await seeded(new Date(now.getTime() + (offsetMs ?? 0)));
      for (let run = 0; run < 2; run += 1) {
        expect(await runWith(offsetMs)).toEqual({ clean: false, lines: [clockRefusedLine] });
        await expectUntouched(seed);
        // The draft still live by the server's clock stays, though `now` may be past its expiry.
        expect(await draftsOf(seed.liveDraftOwner!)).toBe(1);
      }
      const { lines } = await runWith(0);
      expect(lines).toEqual([expect.stringMatching(/; removed 2 outbox events; /)]);
      await expectHandled(seed);
    },
  );

  it("stops before doing anything when reading the server's time fails", async () => {
    const seed = await seeded();
    const refused = new Error("the server's time was refused");
    const calls: Call[] = [];
    await expect(
      runRetention(recording(retention, calls), {
        apply: true,
        now,
        serverTime: async () => {
          throw refused;
        },
      }),
    ).rejects.toBe(refused);
    expect(calls).toEqual([]);
    const lines: string[] = [];
    await expect(
      runRetentionCommand(retention.client, db.name, {
        apply: true,
        now,
        serverTime: async () => {
          throw refused;
        },
        print: (line) => lines.push(line),
      }),
    ).rejects.toBe(refused);
    expect(lines).toEqual([]);
    await expectUntouched(seed);
    // And the read itself passes a failure on, rather than taking it for an unreadable time.
    const failing = { aggregate: () => ({ toArray: () => Promise.reject(refused) }) };
    await expect(readServerTime(failing as never)).rejects.toBe(refused);
  });

  it("does nothing in a dry run with the clock off, so it shows no false counts", async () => {
    const seed = await seeded();
    const calls: Call[] = [];
    const report = await runRetention(recording(retention, calls), {
      apply: false,
      now,
      serverTime: async () => new Date(now.getTime() - 2 * dayMs),
    });
    expect(report).toEqual({
      dated: 0,
      disagreeing: 0,
      draftsRemoved: 0,
      eventsRemoved: 0,
      refusedPlaces: 0,
      clockRefused: true,
    });
    expect(calls).toEqual([]);
    expect(await runWith(null, false)).toEqual({ clean: false, lines: [clockRefusedLine] });
    await expectUntouched(seed);
  });

  it.each([
    ["ahead of", -clockMarginMs],
    ["behind", clockMarginMs],
  ])(
    "believes a host clock exactly a minute %s the server's, and does the whole job",
    async (_case, offsetMs) => {
      const seed = await seeded();
      const { lines } = await runWith(offsetMs);
      expect(lines).toEqual([expect.stringMatching(/; removed 2 outbox events; /)]);
      await expectHandled(seed);
    },
  );

  it("reads the server's own time when no test stands in for it", async () => {
    // The real server's time, with this host's clock: believed, and read without a write.
    const calls: Call[] = [];
    const report = await runRetention(recording(retention, calls), {
      apply: false,
      now: new Date(),
    });
    expect(report.clockRefused).toBeUndefined();
    expect(calls).toEqual([]);
    // And with a `now` a year ahead, the real server's time refuses the whole run.
    const ahead = await runRetention(retention, {
      apply: false,
      now: new Date(Date.now() + 365 * dayMs),
    });
    expect(ahead).toMatchObject({ clockRefused: true, dated: 0, draftsRemoved: 0 });
    const source = readFileSync(join(process.cwd(), "src/lib/data/internal/retention.ts"), "utf8");
    expect(source).toMatch(
      /\{ \$documents: \[\{\}\] \}, \{ \$replaceWith: \{ now: "\$\$NOW" \} \}/,
    );
  });

  it("never lets the command's entry stand in for the server's time", () => {
    const source = readFileSync(join(process.cwd(), "src/lib/data/internal/retention.ts"), "utf8");
    const entry = source.slice(source.indexOf("async function main("));
    expect(entry).toMatch(/runRetentionCommand\(client, database, \{/);
    expect(entry).not.toMatch(/serverTime/);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
