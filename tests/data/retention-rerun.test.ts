import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import { isServerError, type Db, type Document } from "@/lib/data/internal/connection";
import { createRequestService } from "@/lib/data/internal/privileged/request-service";
import { keptUntil, runRetentionCommand } from "@/lib/data/internal/retention";

import { addMember, addOrg, useAppDatabase } from "./access/fixtures";
import { as, http, publish, requestOf } from "./request-fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * A retention run stopped by a read that runs out of time, at every read it makes in turn, and
 * then run again an hour later. However far the first run got, the second must leave every ended
 * request's answers and notes kept until its own date, a leaver's date where the first run set it
 * (or at the second run's clock if the first never reached it), and only the live draft. The
 * first run must reject and print nothing.
 */

let db: TestDatabase;
let root: Db;
const start = new Date("2027-03-01T09:00:00Z");
const clock = { at: start };
/** The two runs' clocks: later than now, as a run's is, an hour apart. */
const firstRun = new Date(Date.now() + 86_400_000);
const secondRun = new Date(firstRun.getTime() + 3_600_000);
const ended: { id: string; at: Date }[] = [];
let leaverRequest: string;
let drafts: Document[];
let liveDraft: unknown;
/** The driver's class for an error the server sent, taken from a real one in beforeAll. */
let ServerError: new (fields: Document) => Error;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const sample = await root.command({ notACommand: 1 }).catch((error: unknown) => error as Error);
  ServerError = sample.constructor as typeof ServerError;
  const org = await addOrg(root);
  const service = createRequestService({
    client: (await db.as("requests")).client,
    database: db.name,
    now: () => clock.at,
  });
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  const hrOnly = await publish(root, org, start, true);
  const other = await publish(root, org, start, true);
  // Four requests closed a minute apart, each with its own date to be given, and a note.
  for (let i = 0; i < 4; i += 1) {
    const id = await requestOf(service, root, await addMember(root, org), hrOnly);
    clock.at = new Date(start.getTime() + (i + 1) * 60_000);
    await service.closeRequest(
      as(hr),
      { requestId: id, version: 1, stepIndex: 0, stepKind: "hr" },
      { reason: "Closed for the time-limit check.", requestId: "req-rerun" },
    );
    ended.push({ id, at: clock.at });
    clock.at = start;
  }
  // A leaver: an ended request, dated at the run's clock, and a draft, removed.
  const leaver = await addMember(root, org);
  leaverRequest = await requestOf(service, root, leaver, hrOnly);
  await service.withdraw(as(leaver), { requestId: leaverRequest, version: 1 }, http);
  await service.saveDraft(as(leaver), {
    formId: other.formId,
    formVersionId: other.versionId,
    values: {},
    version: null,
  });
  await root.collection(collections.people).updateOne({ _id: leaver.person._id } as Document, {
    $set: { employmentStatus: "terminated", leftOn: start, anonymisedAt: start },
    $unset: { name: "", workEmail: "", authUserId: "" },
  });
  // Two drafts of a member: one past the runs' clocks (the TTL hasn't reached it), one live.
  const employee = await addMember(root, org);
  for (const form of [hrOnly, other]) {
    await service.saveDraft(as(employee), {
      formId: form.formId,
      formVersionId: form.versionId,
      values: {},
      version: null,
    });
  }
  await root
    .collection(collections.requestDrafts)
    .updateOne({ ownerId: employee.authUserId } as Document, {
      $set: { expiresAt: new Date(Date.now() + 3_600_000) },
    });
  drafts = await root.collection<Document>(collections.requestDrafts).find({}).toArray();
  liveDraft = drafts.find(
    (draft) =>
      draft.ownerId === employee.authUserId &&
      (draft.expiresAt as Date).getTime() > secondRun.getTime(),
  )?._id;
  expect(liveDraft).toBeDefined();
}, 180_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await db?.drop();
});

/** Back to before any run: nothing dated, every draft in place. */
async function undated() {
  for (const name of [collections.requestAnswers, collections.requestNotes]) {
    await root.collection(name).updateMany({}, { $unset: { expiresAt: "" } });
  }
  await root.collection(collections.requestDrafts).deleteMany({});
  await root
    .collection(collections.requestDrafts)
    .insertMany(drafts.map((draft) => ({ ...draft })));
}

const expiries = async (name: string, filter: Document) =>
  (await root.collection<Document>(name).find(filter).toArray()).map(
    (row) => (row.expiresAt as Date | undefined)?.getTime() ?? null,
  );

describe("a retention run stopped by a read that runs out of time, at each read in turn", () => {
  it("rejects and prints nothing, and a second run an hour later ends where one clean run would", async () => {
    const retention = await db.connect("retention");
    // The command reads through the driver's collection, so its find stands for every read.
    const prototype = Object.getPrototypeOf(
      retention.client.db(db.name).collection(collections.requests),
    ) as { find: (...args: unknown[]) => { toArray: () => Promise<unknown> } };
    const find = prototype.find;
    const run = (now: Date, print: (line: string) => void = () => {}) =>
      runRetentionCommand(retention.client, db.name, {
        apply: true,
        now,
        serverTime: async () => now,
        print,
      });
    try {
      // How many reads a clean run makes.
      await undated();
      let reads = 0;
      const counting = vi.spyOn(prototype, "find").mockImplementation(function (
        this: unknown,
        ...args: unknown[]
      ) {
        reads += 1;
        return find.apply(this, args);
      });
      expect(await run(firstRun)).toBe(true);
      counting.mockRestore();
      // The leavers, the requests pages, each request's decisions and the leavers' accounts; then
      // the notifier's places and one page for each of the three outboxes, empty here.
      expect(reads).toBe(13);

      for (let nth = 1; nth <= reads; nth += 1) {
        await undated();
        let made = 0;
        const timingOut = vi.spyOn(prototype, "find").mockImplementation(function (
          this: unknown,
          ...args: unknown[]
        ) {
          const cursor = find.apply(this, args);
          if (++made === nth) {
            cursor.toArray = () =>
              Promise.reject(
                new ServerError({
                  message: "operation exceeded time limit",
                  ok: 0,
                  code: 50,
                  codeName: "MaxTimeMSExpired",
                }),
              );
          }
          return cursor;
        });
        const lines: string[] = [];
        const failure = await run(firstRun, (line) => lines.push(line)).then(
          () => null,
          (error: unknown) => error,
        );
        timingOut.mockRestore();
        expect(isServerError(failure, 50), `read ${nth}`).toBe(true);
        expect(lines, `read ${nth}`).toEqual([]);
        const [leaverAfterFailure] = await expiries(collections.requestAnswers, {
          _id: leaverRequest,
        });

        expect(await run(secondRun), `read ${nth}`).toBe(true);
        for (const request of ended) {
          const until = keptUntil(request.at).getTime();
          expect(
            await expiries(collections.requestAnswers, { _id: request.id }),
            `read ${nth}`,
          ).toEqual([until]);
          expect(
            await expiries(collections.requestNotes, { requestId: request.id }),
            `read ${nth}`,
          ).toEqual([until]);
        }
        // A date the first run set stands; one it didn't reach is the second run's.
        const [leaverDate] = await expiries(collections.requestAnswers, { _id: leaverRequest });
        expect(leaverDate, `read ${nth}`).toBe(leaverAfterFailure ?? secondRun.getTime());
        const left = await root.collection<Document>(collections.requestDrafts).find({}).toArray();
        expect(
          left.map((draft) => String(draft._id)),
          `read ${nth}`,
        ).toEqual([String(liveDraft)]);
      }
    } finally {
      await retention.client.close();
    }
  }, 120_000);
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
