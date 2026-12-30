import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  createNotifier,
  missingStateMessage,
  noRulesMessage,
  noticeId,
  notifierEnvironment,
  onlyRepeats,
  startModeOf,
  type NotifierHooks,
  type Rule,
  type StartMode,
} from "@/lib/data/internal/notifier/notifier";

import { createTestDatabase, type TestDatabase } from "./support";

/*
 * The notifier's core: how it starts, follows, stores its place and stops, and why each notice is
 * made exactly once. The rules here are stubs: a request event tells one account, and a question
 * event tells each asker, keyed by the FAQ. The real recipient rules are tested on their own.
 */

const opened: TestDatabase[] = [];
afterAll(async () => {
  await Promise.all(opened.map((db) => db.drop()));
});

// A test that fails before stopping its notifiers must not leave them following.
const running: { controller: AbortController; done: Promise<unknown> }[] = [];
afterEach(async () => {
  const started = running.splice(0);
  for (const one of started) one.controller.abort();
  await Promise.all(started.map((one) => one.done));
});

let sequence = 0;
const uuid = () => `00000000-0000-4000-8000-${(++sequence).toString().padStart(12, "0")}`;

const rules: Record<"requestEvents" | "questionEvents", Rule> = {
  requestEvents: async (event) => [
    {
      recipientId: event.requestRef,
      kind: "request.approved",
      ref: { type: "request", id: event.requestRef },
      key: String(event._id),
    },
  ],
  questionEvents: async (event) =>
    (event.askers as string[]).map((recipientId) => ({
      recipientId,
      kind: "question.answered" as const,
      ref: { type: "faq" as const, id: event.faqRef },
      key: String(event.faqRef),
    })),
};

type World = Awaited<ReturnType<typeof world>>;

/** A database of its own, written to as root, with a way to start notifiers on it. */
async function world(tag: string) {
  const db = await createTestDatabase(import.meta.url, { tag });
  opened.push(db);
  const root = await db.as("root");
  const notifierDb = await db.as("notifier");
  // The id class, from a scratch collection, so no outbox holds an event the tests didn't write.
  const seed = await root.collection("idSource").insertOne({});
  const ObjectIdClass = (seed.insertedId as object).constructor as new () => unknown;
  // The server's error class, to simulate an error only a long-stopped worker meets.
  const ServerError = await root
    .collection("idSource")
    .insertOne({ _id: seed.insertedId })
    .then(
      () => null,
      (error: object) =>
        error.constructor as new (fields: { message: string; code: number }) => Error,
    );

  const notices = () => root.collection(collections.notifications);
  const state = (outbox = "requestEvents") =>
    root.collection<Document>(collections.notifierState).findOne({ _id: outbox as never });

  return {
    root,
    name: db.name,
    notifierClient: notifierDb.client,
    notices,
    state,
    newId: () => new ObjectIdClass(),
    /** The error the server gives when it no longer holds the place asked for. */
    historyLost: () => new ServerError!({ message: "history lost", code: 286 }),
    async writeRequests(count: number, at = new Date()) {
      const events = Array.from({ length: count }, () => requestEvent(at));
      await root.collection(collections.requestEvents).insertMany(events);
      return events;
    },
    async writeQuestion(askers: string[], at = new Date()) {
      await root
        .collection(collections.questionEvents)
        .insertOne({ kind: "group_answered", faqRef: new ObjectIdClass(), askers, at });
    },
    /** Starts a notifier and returns once every outbox it follows has caught up. */
    async start(mode: StartMode = "default", hooks: NotifierHooks = {}) {
      const notifier = createNotifier({
        client: notifierDb.client,
        database: db.name,
        rules,
        hooks,
      });
      const controller = new AbortController();
      const idle = new Set<string>();
      const following = notifier.follow({
        signal: controller.signal,
        mode,
        onIdle: (outbox) => idle.add(outbox),
      });
      const failed = following.then(
        () => null,
        (error: unknown) => error,
      );
      running.push({ controller, done: failed });
      await vi.waitFor(
        async () => {
          if (await isSettled(failed)) return;
          expect(idle.size).toBe(2);
        },
        { timeout: 15_000, interval: 50 },
      );
      return {
        failed,
        async stop() {
          controller.abort();
          return failed;
        },
      };
    },
    async noticeCount() {
      return notices().countDocuments();
    },
  };
}

const requestEvent = (at = new Date()): Document => ({
  requestRef: uuid(),
  kind: "approved",
  at,
});

const isSettled = (promise: Promise<unknown>) =>
  Promise.race([
    promise.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 0)),
  ]);

const until = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 15_000, interval: 100 });

/** Starts on an empty outbox, the way a fresh install does, and stops. */
async function firstRun(w: World) {
  const running = await w.start();
  expect(await running.stop()).toBeNull();
}

describe("a crash between the inserts and the stored place", () => {
  it("repeats only inserts the database refuses, so each notice exists once", async () => {
    const w = await world("crash_after_inserts");
    await firstRun(w);
    let crashed = false;
    const running = await w.start("default", {
      afterInserts: async () => {
        if (crashed) return;
        crashed = true;
        throw new Error("crash after the inserts");
      },
    });
    const [event] = await w.writeRequests(1);
    await expect(running.failed).resolves.toMatchObject({ message: "crash after the inserts" });

    const again = await w.start();
    await w.writeRequests(2);
    await until(async () => expect(await w.noticeCount()).toBe(3));
    await again.stop();
    // The crashed event was processed twice and made one notice.
    expect(
      await w
        .notices()
        .countDocuments({ _id: noticeId(String(event._id), event.requestRef) as never }),
    ).toBe(1);
  });

  it("makes the notice of an event whose inserts failed, because the place was not moved", async () => {
    const w = await world("crash_before_inserts");
    await firstRun(w);
    let failedOnce = false;
    const broken = createNotifier({
      client: (await (opened.at(-1) as TestDatabase).as("notifier")).client,
      database: (opened.at(-1) as TestDatabase).name,
      rules: {
        ...rules,
        requestEvents: async (event, db: Db) => {
          if (!failedOnce) {
            failedOnce = true;
            throw new Error("the insert failed");
          }
          return rules.requestEvents(event, db);
        },
      },
    });
    const controller = new AbortController();
    const failing = broken.follow({ signal: controller.signal }).catch((error: unknown) => error);
    running.push({ controller, done: failing });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await w.writeRequests(1);
    await expect(failing).resolves.toMatchObject({ message: "the insert failed" });

    // Storing the place before the inserts would skip this event now.
    const again = await w.start();
    await until(async () => expect(await w.noticeCount()).toBe(1));
    await again.stop();
  });
});

describe("a stop", () => {
  it("is kept when it comes before following starts, or during its first reads", async () => {
    const w = await world("stopped_first");
    const notifier = createNotifier({ client: w.notifierClient, database: w.name, rules });
    const stopped = new AbortController();
    stopped.abort();
    await expect(notifier.follow({ signal: stopped.signal })).resolves.toBeUndefined();
    // Told to stop while it still reads the state, before it would listen for a stop.
    const soon = new AbortController();
    const following = notifier.follow({ signal: soon.signal });
    soon.abort();
    await expect(following).resolves.toBeUndefined();
  });
});

describe("a restart with events written while it was down", () => {
  it("resumes from the stored token and makes each event's notices once", async () => {
    const w = await world("restart");
    await firstRun(w);
    await w.writeRequests(20);
    for (let n = 0; n < 10; n += 1) await w.writeQuestion([uuid(), uuid()]);

    const running = await w.start();
    await until(async () => expect(await w.noticeCount()).toBe(40));
    await running.stop();
    expect((await w.state())?.resumeToken).not.toBeNull();
  });
});

describe("no rules", () => {
  it("refuses to start and stores nothing, so no event's place moves past it", async () => {
    const w = await world("no_rules");
    await w.writeRequests(3);
    const notifier = createNotifier({
      client: w.notifierClient,
      database: w.name,
      rules: {},
    });
    for (const mode of ["default", "from-now", "replay"] as const) {
      await expect(notifier.follow({ signal: new AbortController().signal, mode })).rejects.toThrow(
        noRulesMessage,
      );
    }
    expect(await w.root.collection(collections.notifierState).countDocuments()).toBe(0);
    expect(await w.noticeCount()).toBe(0);
  });
});

describe("a missing state", () => {
  it("refuses to start over retained events, with the fixed message", async () => {
    const w = await world("missing_refused");
    await w.writeRequests(20);
    const running = await w.start();
    await expect(running.failed).resolves.toMatchObject({ message: missingStateMessage });
    expect(await w.noticeCount()).toBe(0);
    expect(await w.state()).toBeNull();
  });

  it("with --from-now, makes no notice for earlier events and follows the new ones", async () => {
    const w = await world("missing_from_now");
    await w.writeRequests(20);
    const running = await w.start("from-now");
    await w.writeRequests(1);
    await until(async () => expect(await w.noticeCount()).toBe(1));
    await running.stop();
  });

  it("with --replay, notifies the retained events once, then follows", async () => {
    const w = await world("missing_replay");
    await w.writeRequests(20);
    const running = await w.start("replay");
    expect(await w.noticeCount()).toBe(20);
    await w.writeRequests(1);
    await until(async () => expect(await w.noticeCount()).toBe(21));
    await running.stop();
  });

  it("after a crash in the middle of a replay, replays again on a plain restart", async () => {
    const w = await world("replay_crash");
    await w.writeRequests(20);
    let replayed = 0;
    const running = await w.start("replay", {
      duringReplay: async (outbox) => {
        if (outbox === "requestEvents" && ++replayed === 5) throw new Error("crash in the replay");
      },
    });
    await expect(running.failed).resolves.toMatchObject({ message: "crash in the replay" });
    const left = await w.state();
    expect(left?.startAt).toBeInstanceOf(Date);
    expect(left?.passedAt).toBeUndefined();

    // Without --replay: the unfinished replay is recognised, not refused as missing state.
    const again = await w.start();
    expect(await w.noticeCount()).toBe(20);
    // The restart notes its own start time, at or after the crashed one, and ends its replay
    // there; times are kept to the second, so the two starts may differ by one.
    await until(async () => {
      const after = await w.state();
      expect((after?.startAt as Date).getTime()).toBeGreaterThanOrEqual(
        (left?.startAt as Date).getTime(),
      );
      expect((after?.passedAt as Date | undefined)?.getTime()).toBe(
        (after?.startAt as Date).getTime(),
      );
    });
    await again.stop();
  });

  it("after a crash between noting the time and following, restarts from the stored time", async () => {
    const w = await world("first_run_crash");
    const running = await w.start("default", {
      beforeFollow: async () => {
        throw new Error("crash before following");
      },
    });
    await expect(running.failed).resolves.toMatchObject({ message: "crash before following" });
    expect((await w.state())?.passedAt).toBeInstanceOf(Date);
    await w.writeRequests(3);

    const again = await w.start();
    await until(async () => expect(await w.noticeCount()).toBe(3));
    await again.stop();
  });
});

describe("a lost history", () => {
  it("clears only the token, replays, keeps passedAt until the replay ends, then follows", async () => {
    const w = await world("history_lost");
    await firstRun(w);
    await w.writeRequests(5);
    const before = await w.state();

    // The server says it no longer holds the place: simulated, since a test server never loses it.
    let lost = false;
    const seen: { passedAt: unknown; startAt: unknown; token: unknown }[] = [];
    let wrote = false;
    const running = await w.start("default", {
      afterWatch: async (outbox) => {
        if (outbox !== "requestEvents" || lost) return;
        lost = true;
        throw w.historyLost();
      },
      duringReplay: async (outbox) => {
        if (outbox !== "requestEvents") return;
        const state = await w.state();
        seen.push({
          passedAt: state?.passedAt,
          startAt: state?.startAt,
          token: state?.resumeToken,
        });
        if (!wrote) {
          wrote = true;
          await w.writeRequests(1);
        }
      },
    });
    await until(async () => expect(await w.noticeCount()).toBe(6));
    await running.stop();
    // The document stayed; during the replay the token was cleared, passedAt held still and
    // startAt was newer; once it ended, passedAt reached startAt, and the event written during
    // the replay, read from the stream after it, moved passedAt on.
    expect(seen.length).toBeGreaterThan(0);
    for (const one of seen) {
      expect(one.token).toBeNull();
      expect(one.passedAt).toEqual(before?.passedAt);
      expect((one.startAt as Date).getTime()).toBeGreaterThanOrEqual(
        (before?.passedAt as Date).getTime(),
      );
    }
    const after = await w.state();
    expect((after?.passedAt as Date).getTime()).toBeGreaterThanOrEqual(
      (seen[0].startAt as Date).getTime(),
    );
  });
});

describe("writers' clocks", () => {
  it("notifies an event dated behind and one dated ahead, around a replay, once each", async () => {
    const w = await world("writer_clocks");
    const behind = new Date(Date.now() - 15 * 60_000);
    const ahead = new Date(Date.now() + 86_400_000);
    await w.writeRequests(1, behind);
    let wrote = false;
    const running = await w.start("replay", {
      duringReplay: async () => {
        if (wrote) return;
        wrote = true;
        await w.writeRequests(1, ahead);
      },
    });
    await w.writeRequests(1, behind);
    await until(async () => expect(await w.noticeCount()).toBe(3));
    await running.stop();
  });
});

describe("an insert's failure with a write-concern error", () => {
  /**
   * The driver's own errors: a real duplicate-key failure, and copies whose result reports a
   * write-concern error as the driver does, alone (no write errors) or with the duplicates.
   */
  async function bulkErrors(w: World) {
    const scratch = w.root.collection<Document>("bulkErrorSource");
    const id = w.newId();
    const real = await scratch
      .insertMany([{ _id: id }, { _id: id }] as never[], { ordered: false })
      .then(
        () => null,
        (error: unknown) => error as Error & { result: object; writeErrors: unknown },
      );
    if (!real) throw new Error("expected a duplicate-key failure");
    const BulkError = real.constructor as new (error: object, result: object) => Error;
    const concern = { code: 64, errmsg: "waiting for replication timed out" };
    const result = real.result as { result: Document };
    const withConcern = Object.create(result, {
      result: { value: { ...result.result, writeConcernErrors: [concern] } },
    }) as object;
    return {
      real,
      // As the driver throws it: no write errors, the failure only in the result.
      concernOnly: new BulkError({ message: concern.errmsg, code: concern.code }, withConcern),
      repeatsAndConcern: new BulkError(
        { message: real.message, code: 11000, writeErrors: real.writeErrors },
        withConcern,
      ),
    };
  }

  it("passes only duplicates with no write-concern error as repeats", async () => {
    const w = await world("bulk_shapes");
    const { real, concernOnly, repeatsAndConcern } = await bulkErrors(w);
    for (const made of [concernOnly, repeatsAndConcern]) {
      expect((made as { writeConcernError?: unknown }).writeConcernError).toBeUndefined();
      expect(
        (
          made as unknown as { result: { getWriteConcernError: () => unknown } }
        ).result.getWriteConcernError(),
      ).toBeTruthy();
    }
    expect(onlyRepeats(real)).toBe(true);
    expect(onlyRepeats(concernOnly)).toBe(false);
    expect(onlyRepeats(repeatsAndConcern)).toBe(false);
    expect(onlyRepeats(new Error("other"))).toBe(false);
  });

  it.each(["concernOnly", "repeatsAndConcern"] as const)(
    "stops on %s without moving the place, and a restart makes the notice",
    async (kind) => {
      const w = await world(`bulk_${kind}`);
      await firstRun(w);
      const error = (await bulkErrors(w))[kind];
      const before = await w.state();
      const proto = Object.getPrototypeOf(w.notices()) as {
        insertMany: (...args: unknown[]) => Promise<unknown>;
      };
      const original = proto.insertMany;
      let thrown = false;
      const spy = vi.spyOn(proto, "insertMany").mockImplementation(function (
        this: { collectionName: string },
        ...args: unknown[]
      ) {
        if (this.collectionName === collections.notifications && !thrown) {
          thrown = true;
          return Promise.reject(error);
        }
        return original.apply(this, args);
      });
      try {
        const running = await w.start();
        await w.writeRequests(1);
        await expect(running.failed).resolves.toBe(error);
      } finally {
        spy.mockRestore();
      }
      expect((await w.state())?.resumeToken).toEqual(before?.resumeToken);
      const again = await w.start();
      await until(async () => expect(await w.noticeCount()).toBe(1));
      expect(await again.stop()).toBeNull();
    },
  );
});

describe("the command's settings", () => {
  it("reads only its two settings, the environment over the files, quotes stripped", () => {
    const directory = mkdtempSync(join(tmpdir(), "notifier-env-"));
    writeFileSync(join(directory, ".env.local"), "MONGODB_DATABASE=from_file\nMONGODB_URL=other\n");
    writeFileSync(
      join(directory, ".env.data"),
      'MONGODB_NOTIFIER_URL="mongodb://notifier@host/db"\nMONGODB_ROOT_PASSWORD=secret\n',
    );
    const settings = notifierEnvironment(directory, { MONGODB_DATABASE: "from_env" });
    expect(settings).toEqual({
      MONGODB_DATABASE: "from_env",
      MONGODB_NOTIFIER_URL: "mongodb://notifier@host/db",
    });
    writeFileSync(join(directory, ".env.data"), "MONGODB_NOTIFIER_URL=a\nMONGODB_NOTIFIER_URL=b\n");
    expect(() => notifierEnvironment(directory, {})).toThrow(/more than once/);
  });

  it("refuses both start flags, and reads either alone", () => {
    expect(() => startModeOf(["--replay", "--from-now"])).toThrow(/not both/);
    expect(startModeOf(["--replay"])).toBe("replay");
    expect(startModeOf(["--from-now"])).toBe("from-now");
    expect(startModeOf([])).toBe("default");
  });

  it("refuses a client that is not the notifier user of the database", async () => {
    const w = await world("client_check");
    expect(() => createNotifier({ client: w.root.client, database: w.name, rules })).toThrow(
      /must connect as the notifier user/,
    );
    expect(() =>
      createNotifier({ client: w.notifierClient, database: `${w.name}_other`, rules }),
    ).toThrow(/must connect as the notifier user/);
  });
});

describe("two workers", () => {
  it("make each notice once over the same events", async () => {
    const w = await world("two_workers");
    await firstRun(w);
    const [first, second] = [await w.start(), await w.start()];
    await w.writeRequests(50);
    await until(async () => expect(await w.noticeCount()).toBe(50));
    expect([await first.stop(), await second.stop()]).toEqual([null, null]);
    expect(await w.noticeCount()).toBe(50);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
