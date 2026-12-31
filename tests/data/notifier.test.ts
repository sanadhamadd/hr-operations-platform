import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Document } from "@/lib/data/internal/connection";
import {
  createNotifier,
  gapSeen,
  missingStateMessage,
  noRulesMessage,
  noticeId,
  replayingLine,
  notifierEnvironment,
  ignoredFlagLine,
  isPassing,
  startModeOf,
  type NotifierHooks,
  type NotifierStatus,
  type Rule,
  type StartMode,
  UnknownKindError,
} from "@/lib/data/internal/notifier/notifier";

import { createTestDatabase, type TestDatabase } from "./support";

/*
 * The notifier's core: how it starts, follows, stores its place and stops, and why each notice is
 * made exactly once. The rules here are stubs: a request event tells one account, and a question
 * event tells each asker, keyed by the FAQ. The real recipient rules are tested on their own.
 *
 * The restart and two-worker tests run once in the suite. Before a change to the notifier lands,
 * run them 20 rounds, three times in a row:
 *   NOTIFIER_ROUNDS=20 npm run test:data -- tests/data/notifier.test.ts -t "round"
 */

const opened: TestDatabase[] = [];
// A test that fails before stopping its notifiers must not leave them following.
const running: { controller: AbortController; done: Promise<unknown> }[] = [];
// Each test's databases go at its end, once its notifiers have stopped: kept until the file ends,
// their clients, and the server's own streams that keep each one's search indexes in step, would
// pile up round after round.
afterEach(async () => {
  const started = running.splice(0);
  for (const one of started) one.controller.abort();
  await Promise.all(started.map((one) => one.done));
  await Promise.all(opened.splice(0).map((db) => db.drop()));
});

let sequence = 0;
const uuid = () => `00000000-0000-4000-8000-${(++sequence).toString().padStart(12, "0")}`;

const rules: Record<"requestEvents" | "questionEvents" | "suggestionEvents", Rule> = {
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
  // No test here writes a suggestion event; the outbox is followed all the same.
  suggestionEvents: async () => [],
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
    /** A time limit reached on a read: a failure that passes on its own. */
    timedOut: () => new ServerError!({ message: "operation exceeded time limit", code: 50 }),
    async writeRequests(count: number, at = new Date()) {
      const events = Array.from({ length: count }, () => requestEvent(at));
      await root.collection(collections.requestEvents).insertMany(events);
      return events;
    },
    async writeQuestion(askers: string[], at = new Date()) {
      const event = {
        kind: "group_answered",
        faqRef: new ObjectIdClass(),
        askers,
        at,
      };
      await root.collection(collections.questionEvents).insertOne(event);
      return event as Document;
    },
    /** A notifier on this database, with the stub rules unless others are given. */
    notifier(options: Partial<Parameters<typeof createNotifier>[0]> = {}) {
      return createNotifier({
        client: notifierDb.client,
        database: db.name,
        rules,
        ...options,
      });
    },
    /** Starts a notifier and returns once every outbox it follows has caught up. */
    async start(
      mode: StartMode = "default",
      hooks: NotifierHooks = {},
      options: Partial<Parameters<typeof createNotifier>[0]> = {},
    ) {
      const notifier = createNotifier({
        client: notifierDb.client,
        database: db.name,
        rules,
        hooks,
        ...options,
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
          expect(idle.size).toBe(3);
        },
        { timeout: 15_000, interval: 50 },
      );
      return {
        failed,
        status: notifier.status,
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

/** The restart and concurrency tests run this many rounds, each over its own database. */
const roundCount = Number(process.env.NOTIFIER_ROUNDS ?? "1");
if (!Number.isInteger(roundCount) || roundCount < 1) {
  throw new Error("NOTIFIER_ROUNDS must be a whole number of at least 1.");
}
const rounds = Array.from({ length: roundCount }, (_, index) => index + 1);

/** Starts on an empty outbox, the way a fresh install does, and stops. */
async function firstRun(w: World) {
  const running = await w.start();
  expect(await running.stop()).toBeNull();
}

describe("a crash between the inserts and the stored place", () => {
  it.each(rounds)(
    "repeats only inserts the database refuses, so each notice exists once (round %i)",
    async (round) => {
      const w = await world(`crash_after_inserts_${round}`);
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
      await expect(running.failed).resolves.toMatchObject({
        message: "crash after the inserts",
      });

      const again = await w.start();
      await w.writeRequests(2);
      await until(async () => expect(await w.noticeCount()).toBe(3));
      await again.stop();
      // The crashed event was processed twice and made one notice.
      expect(
        await w.notices().countDocuments({
          _id: noticeId(String(event._id), event.requestRef) as never,
        }),
      ).toBe(1);
    },
  );

  it.each(rounds)(
    "makes the notice of an event whose inserts never ran, because the place was not moved (round %i)",
    async (round) => {
      const w = await world(`crash_before_inserts_${round}`);
      await firstRun(w);
      const running = await w.start("default", {
        beforeInserts: async () => {
          throw new Error("crash before the inserts");
        },
      });
      await w.writeRequests(1);
      await expect(running.failed).resolves.toMatchObject({
        message: "crash before the inserts",
      });
      expect(await w.noticeCount()).toBe(0);

      // Storing the place before the inserts would skip this event now.
      const again = await w.start();
      await until(async () => expect(await w.noticeCount()).toBe(1));
      await again.stop();
    },
  );
});

describe("a stop", () => {
  it("is kept when it comes before following starts, or during its first reads", async () => {
    const w = await world("stopped_first");
    const notifier = createNotifier({
      client: w.notifierClient,
      database: w.name,
      rules,
    });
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

describe("the line that it follows", () => {
  /**
   * Starts a notifier that, when told it follows, notes what the database held at that moment:
   * every outbox's stored place, and the notices made so far.
   */
  function startTold(
    w: World,
    mode: StartMode = "default",
    hooks: NotifierHooks = {},
    options: Partial<Parameters<typeof createNotifier>[0]> = {},
  ) {
    const notifier = w.notifier({ hooks, ...options });
    const controller = new AbortController();
    const tells: Promise<{ places: Document[]; notices: number }>[] = [];
    const following = notifier.follow({
      signal: controller.signal,
      mode,
      onFollowing: () =>
        tells.push(
          Promise.all([
            w.root.collection(collections.notifierState).find({}).toArray(),
            w.noticeCount(),
          ]).then(([places, notices]) => ({ places, notices })),
        ),
    });
    const failed = following.then(
      () => null,
      (error: unknown) => error,
    );
    running.push({ controller, done: failed });
    return {
      tells,
      failed,
      controller,
      async stop() {
        controller.abort();
        return failed;
      },
    };
  }

  /** Waits for the one tell, and gives what was stored by then. */
  async function toldOnce(started: ReturnType<typeof startTold>) {
    await until(async () => expect(started.tells.length).toBe(1));
    const [seen] = await Promise.all(started.tells);
    return seen;
  }

  /** Every outbox's starting point was stored: its start time and its place. */
  const expectAllPlaced = (stored: Document[]) => {
    // The state also holds the worker's check-in, which isn't a place.
    const places = stored.filter((place) => Object.keys(rules).includes(String(place._id)));
    expect(places.map((place) => place._id).sort()).toEqual(Object.keys(rules).sort());
    for (const place of places) {
      expect(place.startAt).toBeInstanceOf(Date);
      expect(place.passedAt).toBeInstanceOf(Date);
    }
  };

  it.each(["default", "from-now"] as const)(
    "is told once, after every outbox stored its start, on a first run (%s)",
    async (mode) => {
      const w = await world(`told_first_${mode}`);
      if (mode === "from-now") await w.writeRequests(3);
      const started = startTold(w, mode);
      const seen = await toldOnce(started);
      expectAllPlaced(seen.places);
      expect(seen.notices).toBe(0);
      await w.writeRequests(1);
      await until(async () => expect(await w.noticeCount()).toBe(1));
      expect(await started.stop()).toBeNull();
      expect(started.tells).toHaveLength(1);
    },
  );

  it("is told once with --replay, only after the replay ended", async () => {
    const w = await world("told_replay");
    await w.writeRequests(20);
    const started = startTold(w, "replay");
    const seen = await toldOnce(started);
    expectAllPlaced(seen.places);
    expect(seen.notices).toBe(20);
    expect(await started.stop()).toBeNull();
    expect(started.tells).toHaveLength(1);
  });

  it("is told once on a restart, from a stored token and from a stored start time", async () => {
    const w = await world("told_restart");
    await firstRun(w);
    // The request outbox now holds a token; the others keep only their start time.
    const before = await w.start();
    await w.writeRequests(2);
    await until(async () => expect(await w.noticeCount()).toBe(2));
    await before.stop();
    expect((await w.state("requestEvents"))?.resumeToken).not.toBeNull();
    expect((await w.state("questionEvents"))?.resumeToken).toBeNull();

    const started = startTold(w);
    expectAllPlaced((await toldOnce(started)).places);
    expect(await started.stop()).toBeNull();
    expect(started.tells).toHaveLength(1);
  });

  it("is told once after a lost place, only after its replay ended", async () => {
    const w = await world("told_lost");
    await firstRun(w);
    await w.writeRequests(5);
    let lost = false;
    const started = startTold(w, "default", {
      afterWatch: async (outbox) => {
        if (outbox !== "requestEvents" || lost) return;
        lost = true;
        throw w.historyLost();
      },
    });
    const seen = await toldOnce(started);
    expect(lost).toBe(true);
    expectAllPlaced(seen.places);
    expect(seen.notices).toBe(5);
    expect(await started.stop()).toBeNull();
    expect(started.tells).toHaveLength(1);
  });

  it("waits for an outbox that is retrying, and isn't told again on a reconnect", async () => {
    const w = await world("told_retry");
    let startFailures = 0;
    let readFailures = 0;
    const started = startTold(
      w,
      "default",
      {
        beforeStep: async (step, outbox) => {
          if (outbox !== "questionEvents") return;
          if (step === "startingPoint" && startFailures < 3) {
            startFailures += 1;
            throw w.timedOut();
          }
          // Once told, the stream fails a read: the outbox closes it and opens another.
          if (step === "tryNext" && started.tells.length === 1 && readFailures < 2) {
            readFailures += 1;
            throw w.timedOut();
          }
        },
      },
      { retryDelayMs: () => 0 },
    );
    const seen = await toldOnce(started);
    expect(startFailures).toBe(3);
    expectAllPlaced(seen.places);
    await until(async () => expect(readFailures).toBe(2));
    await w.writeQuestion([uuid()]);
    await until(async () => expect(await w.noticeCount()).toBe(1));
    expect(await started.stop()).toBeNull();
    expect(started.tells).toHaveLength(1);
  });

  it("is never told on a refused start", async () => {
    const w = await world("told_refused");
    await w.writeRequests(3);
    const started = startTold(w);
    await expect(started.failed).resolves.toMatchObject({ message: missingStateMessage });
    expect(started.tells).toHaveLength(0);
  });

  it("is never told on a stop before every outbox has started", async () => {
    const w = await world("told_stopped");
    const stoppedFirst = startTold(w);
    stoppedFirst.controller.abort();
    expect(await stoppedFirst.failed).toBeNull();
    expect(stoppedFirst.tells).toHaveLength(0);

    // Stopped while the last outbox is still finding where to start.
    const started = startTold(w, "default", {
      beforeStep: async (step, outbox) => {
        if (step === "startingPoint" && outbox === "suggestionEvents") {
          started.controller.abort();
        }
      },
    });
    expect(await started.failed).toBeNull();
    expect(started.tells).toHaveLength(0);
  });

  it("is what the command prints, and only through the tell", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../../src/lib/data/internal/notifier/notifier.ts", import.meta.url)),
      "utf8",
    );
    const printed = source.match(/console\.log\("notifier: following"\)/g) ?? [];
    expect(printed).toHaveLength(1);
    expect(source).toContain('onFollowing: () => console.log("notifier: following")');
  });
});

describe("the line a replay starts with", () => {
  const replaying = (lines: string[]) =>
    lines.filter((line) => line.startsWith("notifier: replaying"));

  it("is printed once for each outbox replayed with --replay, with its name only", async () => {
    const w = await world("replaying_flag");
    await w.writeRequests(5);
    const lines: string[] = [];
    const running = await w.start("replay", {}, { say: (line) => lines.push(line) });
    expect(await running.stop()).toBeNull();
    // The other outboxes were empty, so only this one replayed.
    expect(replaying(lines)).toEqual([replayingLine("requestEvents")]);
    expect(replayingLine("requestEvents")).toBe("notifier: replaying requestEvents");
  });

  it("is printed once for a lost place's replay", async () => {
    const w = await world("replaying_lost");
    await firstRun(w);
    await w.writeRequests(3);
    let lost = false;
    const lines: string[] = [];
    const running = await w.start(
      "default",
      {
        afterWatch: async (outbox) => {
          if (outbox !== "requestEvents" || lost) return;
          lost = true;
          throw w.historyLost();
        },
      },
      { say: (line) => lines.push(line) },
    );
    await until(async () => expect(await w.noticeCount()).toBe(3));
    expect(await running.stop()).toBeNull();
    expect(replaying(lines)).toEqual([replayingLine("requestEvents")]);
  });

  it("is printed again by a restart that finds a replay unfinished", async () => {
    const w = await world("replaying_unfinished");
    await w.writeRequests(10);
    let replayed = 0;
    const first: string[] = [];
    const crashed = await w.start(
      "replay",
      {
        duringReplay: async (outbox) => {
          if (outbox === "requestEvents" && ++replayed === 5)
            throw new Error("crash in the replay");
        },
      },
      { say: (line) => first.push(line) },
    );
    await expect(crashed.failed).resolves.toMatchObject({ message: "crash in the replay" });
    expect(replaying(first)).toEqual([replayingLine("requestEvents")]);

    const again: string[] = [];
    const restarted = await w.start("default", {}, { say: (line) => again.push(line) });
    expect(await restarted.stop()).toBeNull();
    expect(replaying(again)).toEqual([replayingLine("requestEvents")]);
  });

  it("isn't printed again when the same replay is retried after a passing failure", async () => {
    const w = await world("replaying_retry");
    await w.writeRequests(10);
    let replayed = 0;
    const lines: string[] = [];
    const running = await w.start(
      "replay",
      {
        duringReplay: async (outbox) => {
          if (outbox === "requestEvents" && ++replayed === 5) throw w.timedOut();
        },
      },
      { say: (line) => lines.push(line), retryDelayMs: () => 0 },
    );
    expect(replayed).toBeGreaterThan(5);
    expect(await w.noticeCount()).toBe(10);
    expect(await running.stop()).toBeNull();
    expect(replaying(lines)).toEqual([replayingLine("requestEvents")]);
  });

  it("is never printed by a start without a replay", async () => {
    const w = await world("replaying_none");
    const lines: string[] = [];
    const say = (line: string) => lines.push(line);
    // A first run, then a restart from a stored start time and one from a stored token.
    expect(await (await w.start("default", {}, { say })).stop()).toBeNull();
    expect(await (await w.start("default", {}, { say })).stop()).toBeNull();
    const running = await w.start("default", {}, { say });
    await w.writeRequests(2);
    await until(async () => expect(await w.noticeCount()).toBe(2));
    expect(await running.stop()).toBeNull();
    expect(await (await w.start("default", {}, { say })).stop()).toBeNull();
    // --replay and --from-now ignored over a saved place, and --from-now over retained events.
    expect(await (await w.start("replay", {}, { say })).stop()).toBeNull();
    expect(await (await w.start("from-now", {}, { say })).stop()).toBeNull();
    const fresh = await world("replaying_none_from_now");
    await fresh.writeRequests(3);
    expect(await (await fresh.start("from-now", {}, { say })).stop()).toBeNull();
    expect(replaying(lines)).toEqual([]);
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

describe("a missing rule", () => {
  it("refuses to start, with none or one outbox without a rule, and stores nothing", async () => {
    const w = await world("no_rules");
    await w.writeRequests(3);
    const { suggestionEvents: _left, ...twoOfThree } = rules;
    for (const partial of [{}, twoOfThree]) {
      const notifier = createNotifier({
        client: w.notifierClient,
        database: w.name,
        rules: partial,
      });
      for (const mode of ["default", "from-now", "replay"] as const) {
        await expect(
          notifier.follow({ signal: new AbortController().signal, mode }),
        ).rejects.toThrow(noRulesMessage);
      }
      await expect(notifier.redrive()).rejects.toThrow(noRulesMessage);
    }
    expect(await w.root.collection(collections.notifierState).countDocuments()).toBe(0);
    expect(await w.noticeCount()).toBe(0);
  });
});

describe("a start flag with a saved place", () => {
  it.each(["replay", "from-now"] as const)(
    "is ignored with one fixed line per outbox (--%s), and the worker resumes",
    async (mode) => {
      const w = await world(`flag_${mode}`);
      await firstRun(w);
      await w.writeRequests(2);
      const lines: string[] = [];
      const running = await w.start(mode, {}, { say: (line) => lines.push(line) });
      await until(async () => expect(await w.noticeCount()).toBe(2));
      expect(await running.stop()).toBeNull();
      expect([...lines].sort()).toEqual(
        (Object.keys(rules).sort() as (keyof typeof rules)[]).map((outbox) =>
          ignoredFlagLine(mode, outbox),
        ),
      );
      expect(lines[0]).toMatch(
        /^notifier: --(replay|from-now) ignored for \w+: a saved place exists$/,
      );
      // Resumed, not replayed: each event's notice once.
      expect(await w.noticeCount()).toBe(2);
    },
  );

  it("prints nothing without a flag", async () => {
    const w = await world("flag_none");
    await firstRun(w);
    const lines: string[] = [];
    const running = await w.start("default", {}, { say: (line) => lines.push(line) });
    expect(await running.stop()).toBeNull();
    expect(lines).toEqual([]);
  });
});

describe("a missing state", () => {
  it.each(rounds)(
    "refuses to start over retained events, with the fixed message (round %i)",
    async (round) => {
      const w = await world(`missing_refused_${round}`);
      await w.writeRequests(20);
      const running = await w.start();
      await expect(running.failed).resolves.toMatchObject({
        message: missingStateMessage,
      });
      expect(await w.noticeCount()).toBe(0);
      expect(await w.state()).toBeNull();
    },
  );

  it.each(rounds)(
    "with --from-now, makes no notice for earlier events and follows the new ones (round %i)",
    async (round) => {
      const w = await world(`missing_from_now_${round}`);
      await w.writeRequests(20);
      const running = await w.start("from-now");
      await w.writeRequests(1);
      await until(async () => expect(await w.noticeCount()).toBe(1));
      await running.stop();
    },
  );

  it.each(rounds)(
    "with --replay, notifies the retained events once, then follows (round %i)",
    async (round) => {
      const w = await world(`missing_replay_${round}`);
      await w.writeRequests(20);
      const running = await w.start("replay");
      expect(await w.noticeCount()).toBe(20);
      await w.writeRequests(1);
      await until(async () => expect(await w.noticeCount()).toBe(21));
      await running.stop();
    },
  );

  it.each(rounds)(
    "after a crash in the middle of a replay, replays again on a plain restart (round %i)",
    async (round) => {
      const w = await world(`replay_crash_${round}`);
      await w.writeRequests(20);
      let replayed = 0;
      const running = await w.start("replay", {
        duringReplay: async (outbox) => {
          if (outbox === "requestEvents" && ++replayed === 5)
            throw new Error("crash in the replay");
        },
      });
      await expect(running.failed).resolves.toMatchObject({
        message: "crash in the replay",
      });
      const left = await w.state();
      expect(left?.startAt).toBeInstanceOf(Date);
      expect(left?.passedAt).toBeUndefined();

      // Without --replay: the unfinished replay is recognised, not refused as missing state.
      const again = await w.start();
      expect(await w.noticeCount()).toBe(20);
      // The restart notes its own start time, at or after the crashed one, and ends its replay
      // there; times are kept to the second, so the two starts may differ by one. The stream then
      // brings the events in the margin again, which moves passedAt on from startAt.
      await until(async () => {
        const after = await w.state();
        expect((after?.startAt as Date).getTime()).toBeGreaterThanOrEqual(
          (left?.startAt as Date).getTime(),
        );
        expect((after?.passedAt as Date | undefined)?.getTime()).toBeGreaterThanOrEqual(
          (after?.startAt as Date).getTime(),
        );
      });
      await again.stop();
    },
  );

  it.each(rounds)(
    "after a crash between noting the time and following, restarts from the stored time (round %i)",
    async (round) => {
      const w = await world(`first_run_crash_${round}`);
      const running = await w.start("default", {
        beforeFollow: async () => {
          throw new Error("crash before following");
        },
      });
      await expect(running.failed).resolves.toMatchObject({
        message: "crash before following",
      });
      expect((await w.state())?.passedAt).toBeInstanceOf(Date);
      await w.writeRequests(3);

      const again = await w.start();
      await until(async () => expect(await w.noticeCount()).toBe(3));
      await again.stop();
    },
  );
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

  it("counts a write-concern error as passing, alone or with duplicates, and duplicates alone not", async () => {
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
    expect(isPassing(real)).toBe(false);
    expect(isPassing(concernOnly)).toBe(true);
    expect(isPassing(repeatsAndConcern)).toBe(true);
  });

  it.each(["concernOnly", "repeatsAndConcern"] as const)(
    "backs off on %s and tries the event again, so its notice is made and nothing dead-lettered",
    async (kind) => {
      const w = await world(`bulk_${kind}`);
      await firstRun(w);
      const error = (await bulkErrors(w))[kind];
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
        const running = await w.start("default", {}, { retryDelayMs: () => 20 });
        await w.writeRequests(1);
        await until(async () => expect(await w.noticeCount()).toBe(1));
        expect(thrown).toBe(true);
        expect(await running.stop()).toBeNull();
      } finally {
        spy.mockRestore();
      }
      const letters = await w.root
        .collection<Document>(collections.notifierState)
        .countDocuments({ _id: { $regex: "^dead:" } as never });
      expect(letters).toBe(0);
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
    const settings = notifierEnvironment(directory, {
      MONGODB_DATABASE: "from_env",
    });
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
      createNotifier({
        client: w.notifierClient,
        database: `${w.name}_other`,
        rules,
      }),
    ).toThrow(/must connect as the notifier user/);
  });
});

describe("two workers", () => {
  it.each(rounds)("make each notice once over the same events (round %i)", async (round) => {
    const w = await world(`two_workers_${round}`);
    await firstRun(w);
    const [first, second] = [await w.start(), await w.start()];
    await w.writeRequests(50);
    await until(async () => expect(await w.noticeCount()).toBe(50));
    expect([await first.stop(), await second.stop()]).toEqual([null, null]);
    expect(await w.noticeCount()).toBe(50);
  });
});

describe("a poison event", () => {
  const deadLetters = (w: World) =>
    w.root
      .collection<Document>(collections.notifierState)
      .find({ _id: { $regex: "^dead:" } as never })
      .toArray();

  it("dead-letters an event with no valid time as unreadable, and goes on", async () => {
    const w = await world("no_time");
    await firstRun(w);
    const running = await w.start();
    // The outbox's validator refuses such an event; only a write past it could leave one.
    const odd = { requestRef: uuid(), kind: "approved", at: "not a time" };
    const { insertedId } = await w.root
      .collection(collections.requestEvents)
      .insertOne(odd, { bypassDocumentValidation: true });
    const [next] = await w.writeRequests(1);
    await until(async () => expect(await w.noticeCount()).toBe(1));
    await running.stop();
    expect((await deadLetters(w)).map(({ _id, error }) => [_id, error])).toEqual([
      [`dead:requestEvents:${String(insertedId)}:event`, "unreadable"],
    ]);
    expect(
      await w.notices().countDocuments({
        _id: noticeId(String(next._id), next.requestRef) as never,
      }),
    ).toBe(1);
  });

  it("dead-letters an unreadable event with a fixed word after three tries, and goes on", async () => {
    const w = await world("unreadable");
    await firstRun(w);
    const [poison] = await w.writeRequests(1);
    let tries = 0;
    const running = await w.start(
      "default",
      {},
      {
        rules: {
          ...rules,
          requestEvents: async (event, db) => {
            if (String(event._id) === String(poison._id)) {
              tries += 1;
              throw new Error("Cannot read property 'manager' of undefined: Lisbon");
            }
            return rules.requestEvents(event, db);
          },
        },
      },
    );
    const [next] = await w.writeRequests(1);
    await until(async () => expect(await w.noticeCount()).toBe(1));
    await running.stop();
    expect(tries).toBe(3);
    const letters = await deadLetters(w);
    expect(letters.map(({ at, expiresAt, ...rest }) => (void at, void expiresAt, rest))).toEqual([
      {
        _id: `dead:requestEvents:${String(poison._id)}:event`,
        outbox: "requestEvents",
        kind: "approved",
        error: "unreadable",
      },
    ]);
    // A fixed word only: the error's message is nowhere.
    expect(JSON.stringify(letters)).not.toContain("Lisbon");
    expect(running.status()).toEqual({ oldEvents: 0, deadLetters: 1 });
    expect(
      await w.notices().countDocuments({
        _id: noticeId(String(next._id), next.requestRef) as never,
      }),
    ).toBe(1);
  });

  it("names an unknown kind as such", async () => {
    const w = await world("unknown_kind");
    await firstRun(w);
    const running = await w.start(
      "default",
      {},
      {
        rules: {
          ...rules,
          requestEvents: async () => {
            throw new UnknownKindError();
          },
        },
      },
    );
    await w.writeRequests(1);
    await until(async () => expect(await deadLetters(w)).toHaveLength(1));
    await running.stop();
    expect((await deadLetters(w))[0]).toMatchObject({
      error: "unknown_kind",
      kind: "approved",
    });
  });

  it("dead-letters only the one refused recipient among 500, and a redrive after the fix makes it", async () => {
    const w = await world("one_refused");
    await firstRun(w);
    const askers = Array.from({ length: 500 }, () => uuid());
    const broken = askers[123];
    // The rule of a bug: one asker's notice names a recipient the validator refuses.
    const buggy: Rule = async (event, db) =>
      (await rules.questionEvents(event, db)).map((notice) =>
        notice.recipientId === broken ? { ...notice, recipientId: "not-an-account" } : notice,
      );
    const statuses: NotifierStatus[] = [];
    const running = await w.start(
      "default",
      {},
      {
        rules: { ...rules, questionEvents: buggy },
        onStatus: (status) => statuses.push(status),
      },
    );
    const event = await w.writeQuestion(askers);
    await until(async () => expect(await deadLetters(w)).toHaveLength(1));
    await running.stop();
    expect(await w.noticeCount()).toBe(499);
    const [letter] = await deadLetters(w);
    expect(letter).toMatchObject({
      _id: `dead:questionEvents:${String(event._id)}:${noticeId(String(event.faqRef), "not-an-account")}`,
      error: "refused",
      kind: "group_answered",
    });
    expect(statuses.at(-1)).toEqual({ oldEvents: 0, deadLetters: 1 });

    // Redriven with the rule still broken: it fails again and stays, keeping its first time.
    expect(await w.notifier({ rules: { ...rules, questionEvents: buggy } }).redrive()).toEqual({
      redriven: 0,
      left: 1,
    });
    expect((await deadLetters(w))[0]).toEqual(letter);
    // After the fix: the notice is made, and the letter is marked, so the banner's count falls.
    expect(await w.notifier().redrive()).toEqual({ redriven: 1, left: 0 });
    expect(await w.noticeCount()).toBe(500);
    expect((await deadLetters(w))[0]!.redrivenAt).toBeInstanceOf(Date);
    expect(
      await w.root.collection(collections.notifierState).countDocuments({
        _id: { $regex: "^dead:" } as never,
        redrivenAt: { $exists: false },
      }),
    ).toBe(0);
  });

  it("marks a letter redriven when the rule no longer names its recipient, since none is owed", async () => {
    const w = await world("redrive_dropped");
    await firstRun(w);
    const askers = [uuid(), uuid()];
    const buggy: Rule = async (event, db) =>
      (await rules.questionEvents(event, db)).map((notice) =>
        notice.recipientId === askers[1] ? { ...notice, recipientId: "not-an-account" } : notice,
      );
    const running = await w.start("default", {}, { rules: { ...rules, questionEvents: buggy } });
    await w.writeQuestion(askers);
    await until(async () => expect(await deadLetters(w)).toHaveLength(1));
    await running.stop();
    // Now the rule names only the first asker, say because the second left: nobody is owed it.
    const narrowed: Rule = async (event, db) =>
      (await rules.questionEvents(event, db)).filter((notice) => notice.recipientId === askers[0]);
    expect(await w.notifier({ rules: { ...rules, questionEvents: narrowed } }).redrive()).toEqual({
      redriven: 1,
      left: 0,
    });
    expect(await w.noticeCount()).toBe(1);
    expect((await deadLetters(w))[0]!.redrivenAt).toBeInstanceOf(Date);
  });

  it("leaves a dead letter whose event is gone, to expire", async () => {
    const w = await world("redrive_gone");
    await firstRun(w);
    const running = await w.start(
      "default",
      {},
      {
        rules: {
          ...rules,
          requestEvents: async () => {
            throw new Error("unreadable");
          },
        },
      },
    );
    const [event] = await w.writeRequests(1);
    await until(async () => expect(await deadLetters(w)).toHaveLength(1));
    await running.stop();
    await w.root.collection(collections.requestEvents).deleteOne({ _id: event._id });
    expect(await w.notifier().redrive()).toEqual({ redriven: 0, left: 1 });
  });
});

describe("a passing failure", () => {
  it("backs off and tries the same event again, never passing it", async () => {
    const w = await world("passing");
    await firstRun(w);
    let timeouts = 0;
    const running = await w.start(
      "default",
      {
        beforeRule: async () => {
          if (timeouts < 3) {
            timeouts += 1;
            throw w.timedOut();
          }
        },
      },
      { retryDelayMs: () => 20 },
    );
    await w.writeRequests(1);
    await until(async () => expect(await w.noticeCount()).toBe(1));
    await running.stop();
    expect(timeouts).toBe(3);
    expect(running.status()).toEqual({ oldEvents: 0, deadLetters: 0 });
    expect(
      await w.root
        .collection(collections.notifierState)
        .countDocuments({ _id: { $regex: "^dead:" } as never }),
    ).toBe(0);
  });

  it("stops while backing off without storing the place, so a restart tries the event again", async () => {
    const w = await world("passing_stop");
    await firstRun(w);
    let tried = false;
    const running = await w.start(
      "default",
      {
        beforeRule: async () => {
          tried = true;
          throw w.timedOut();
        },
      },
      { retryDelayMs: () => 60_000 },
    );
    await w.writeRequests(1);
    await until(async () => expect(tried).toBe(true));
    expect(await running.stop()).toBeNull();
    expect((await w.state())?.resumeToken).toBeNull();

    const again = await w.start();
    await until(async () => expect(await w.noticeCount()).toBe(1));
    await again.stop();
  });
});

describe("a passing failure outside an event", () => {
  const steps = ["startingPoint", "ping", "tryNext", "store"] as const;

  it.each(steps)("in %s backs off and resumes from the stored place", async (step) => {
    const w = await world(`passing_${step}`);
    await firstRun(w);
    let failures = 0;
    const running = await w.start(
      "default",
      {
        beforeStep: async (at, outbox) => {
          if (at === step && outbox === "requestEvents" && failures < 1) {
            failures += 1;
            throw w.timedOut();
          }
        },
      },
      // A quiet place is stored on every wait, so each step comes round at once.
      { retryDelayMs: () => 20, idleStoreMs: 0 },
    );
    await until(async () => expect(failures).toBe(1));
    await w.writeRequests(2);
    await until(async () => expect(await w.noticeCount()).toBe(2));
    expect(await running.stop()).toBeNull();
  });

  it("in clearing a lost place's token backs off, and still replays", async () => {
    const w = await world("passing_clear_token");
    await firstRun(w);
    await w.writeRequests(3);
    let lost = false;
    let failures = 0;
    const running = await w.start(
      "default",
      {
        afterWatch: async (outbox) => {
          if (outbox !== "requestEvents" || lost) return;
          lost = true;
          throw w.historyLost();
        },
        beforeStep: async (at, outbox) => {
          if (at === "clearToken" && outbox === "requestEvents" && failures < 1) {
            failures += 1;
            throw w.timedOut();
          }
        },
      },
      { retryDelayMs: () => 20 },
    );
    await until(async () => expect(await w.noticeCount()).toBe(3));
    expect(failures).toBe(1);
    expect(await running.stop()).toBeNull();
  });

  it.each(["from-now", "default"] as const)(
    "in a first start's store keeps the time first noted (%s), so an event between tries is notified",
    async (mode) => {
      const w = await world(`first_store_${mode.replace("-", "_")}`);
      let failed = false;
      const running = await w.start(
        mode,
        {
          beforeStep: async (at, outbox) => {
            if (at !== "store" || outbox !== "requestEvents" || failed) return;
            failed = true;
            // Committed after the time was noted, and before the retry.
            await w.writeRequests(1);
            throw w.timedOut();
          },
        },
        { retryDelayMs: () => 20 },
      );
      await until(async () => expect(await w.noticeCount()).toBe(1));
      expect(failed).toBe(true);
      expect(await running.stop()).toBeNull();
    },
  );

  it.each(["default", "replay"] as const)(
    "follows from the margin before the noted time (%s), so a write in flight is notified once",
    async (mode) => {
      const w = await world(`in_flight_${mode}`);
      // Committed a moment before the time is noted, and hidden from the check and the scan, as a
      // write still in flight would be.
      const seen = mode === "replay" ? await w.writeRequests(1) : [];
      const [late] = await w.writeRequests(1);
      // Two seconds before the time is noted: outside the noted second, so only the margin brings it.
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const running = await w.start(mode, {
        hiddenAtStart: async (outbox) => (outbox === "requestEvents" ? [late._id] : []),
      });
      // A start that throws shows its own error rather than a wait that runs out.
      await Promise.race([
        until(async () => expect(await w.noticeCount()).toBe(seen.length + 1)),
        running.failed.then((error) => {
          if (error) throw error;
        }),
      ]);
      expect(await running.stop()).toBeNull();
      // Each once, though the stream brought the replayed one again.
      for (const event of [...seen, late]) {
        expect(
          await w.notices().countDocuments({
            _id: noticeId(String(event._id), event.requestRef) as never,
          }),
        ).toBe(1);
      }
      expect(await w.noticeCount()).toBe(seen.length + 1);
      // Followed from the margin before the noted time: the event came 2 s before that time, so at
      // least 5 s after where the stream began. Without the margin it would come after it.
      const place = await w.state();
      expect(late.at.getTime() - (place?.startAt as Date).getTime()).toBeGreaterThanOrEqual(5_000);
    },
  );

  it("ignores a stream's close failing on the way out of a passing failure", async () => {
    const w = await world("passing_close");
    await firstRun(w);
    let armed = false;
    const failed = { tryNext: 0, close: 0 };
    const running = await w.start(
      "default",
      {
        beforeStep: async (at, outbox) => {
          if (!armed || outbox !== "requestEvents") return;
          if ((at === "tryNext" || at === "close") && failed[at] < 1) {
            failed[at] += 1;
            throw w.timedOut();
          }
        },
      },
      { retryDelayMs: () => 20 },
    );
    armed = true;
    await w.writeRequests(2);
    await until(async () => expect(await w.noticeCount()).toBe(2));
    expect(failed).toEqual({ tryNext: 1, close: 1 });
    expect(await running.stop()).toBeNull();
  });

  it("checks the outbox after noting the time, so an event written just before it is seen", async () => {
    const w = await world("first_note_then_check");
    let armed = false;
    let wrote = false;
    const running = await w.start("default", {
      // Written at the ping that notes the first start's time, not at an earlier one: armed by
      // the start's own first step. Checked after the note, it is seen; checked before, it would
      // be passed over, as its time is before the noted one.
      beforeStep: async (step, outbox) => {
        if (outbox !== "requestEvents" || wrote) return;
        if (step === "startingPoint") armed = true;
        if (step === "ping" && armed) {
          wrote = true;
          await w.writeRequests(1);
        }
      },
    });
    // The check sees it, so the default start refuses rather than following past it.
    expect(await running.failed).toMatchObject({
      message: missingStateMessage,
    });
    expect(wrote).toBe(true);
    const replayed = await w.start("replay");
    await until(async () => expect(await w.noticeCount()).toBe(1));
    expect(await replayed.stop()).toBeNull();
  });

  it("stops while backing off, and a restart resumes", async () => {
    const w = await world("passing_outside_stop");
    await firstRun(w);
    let armed = false;
    let tried = false;
    const running = await w.start(
      "default",
      {
        beforeStep: async (at, outbox) => {
          if (!armed || at !== "tryNext" || outbox !== "requestEvents") return;
          tried = true;
          throw w.timedOut();
        },
      },
      { retryDelayMs: () => 60_000 },
    );
    armed = true;
    await until(async () => expect(tried).toBe(true));
    expect(await running.stop()).toBeNull();
    await w.writeRequests(1);
    const again = await w.start();
    await until(async () => expect(await w.noticeCount()).toBe(1));
    await again.stop();
  });

  it("stops checking in while an outbox has retried over five minutes, and resumes once it moves", async () => {
    const w = await world("passing_delayed");
    await firstRun(w);
    let shift = 0;
    let failing = false;
    let failures = 0;
    const checkedAt = async () =>
      ((await w.state("heartbeat"))?.checkedAt as Date | undefined)?.getTime() ?? 0;
    const running = await w.start(
      "default",
      {
        beforeStep: async (at, outbox) => {
          if (failing && at === "tryNext" && outbox === "requestEvents") {
            failures += 1;
            throw w.timedOut();
          }
        },
      },
      {
        now: () => new Date(Date.now() + shift),
        retryDelayMs: () => 20,
        checkInMs: 50,
      },
    );
    // Retrying for under five minutes: it still checks in.
    failing = true;
    await until(async () => expect(failures).toBeGreaterThan(0));
    const started = Date.now();
    await until(async () => expect(await checkedAt()).toBeGreaterThan(started));
    // Six minutes on from the first failure.
    shift = 6 * 60_000;
    await new Promise((resolve) => setTimeout(resolve, 200));
    const held = await checkedAt();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await checkedAt()).toBe(held);
    // Moving again: it checks in again.
    failing = false;
    await until(async () => expect(await checkedAt()).toBeGreaterThan(held));
    expect(await running.stop()).toBeNull();
  });

  it("ends a replay told to stop between events, leaving passedAt where it was", async () => {
    const w = await world("replay_stop");
    await w.writeRequests(3);
    const controller = new AbortController();
    const notifier = w.notifier({
      hooks: {
        duringReplay: async (outbox) => {
          if (outbox === "requestEvents") controller.abort();
        },
      },
    });
    await expect(notifier.follow({ signal: controller.signal, mode: "replay" })).resolves.toBe(
      undefined,
    );
    expect(await w.noticeCount()).toBe(1);
    const place = await w.state();
    expect(place?.passedAt).toBeUndefined();
    expect(place?.startAt).toBeInstanceOf(Date);
  });
});

describe("an old event", () => {
  it("makes no notice past 30 days, and a younger one's notice expires 90 days after the event", async () => {
    const w = await world("old_events");
    const day = 86_400_000;
    const [, young] = [
      ...(await w.writeRequests(1, new Date(Date.now() - 40 * day))),
      ...(await w.writeRequests(1, new Date(Date.now() - 20 * day))),
    ];
    const running = await w.start("replay");
    await running.stop();
    expect(await w.noticeCount()).toBe(1);
    // Counted once in the replay, and again if the stream brings it back from the margin: that
    // depends on how soon before the replay it was written, so either count is right.
    const { oldEvents, deadLetters } = running.status();
    expect(oldEvents).toBeGreaterThanOrEqual(1);
    expect(oldEvents).toBeLessThanOrEqual(2);
    expect(deadLetters).toBe(0);
    const notice = await w.notices().findOne({});
    expect(notice?._id).toBe(noticeId(String(young._id), young.requestRef));
    expect((notice?.expiresAt as Date).getTime()).toBe((young.at as Date).getTime() + 90 * day);
  });
});

describe("checking in and the gap check", () => {
  const day = 86_400_000;

  it("decides a gap from the removal mark against the place less a day, and the question outbox's check-in", () => {
    const at = new Date("2031-06-01T12:00:00Z");
    const ago = (days: number) => new Date(at.getTime() - days * day);
    const place = { passedAt: ago(10), checkedAt: ago(0) };
    // Nothing removed, or only what is more than a day before the place: quiet.
    expect(gapSeen("requestEvents", place, undefined, at)).toBe(false);
    expect(gapSeen("requestEvents", place, ago(11.5), at)).toBe(false);
    // Removed up to within a day of the place, or past it: a gap.
    expect(gapSeen("requestEvents", place, ago(10.5), at)).toBe(true);
    expect(gapSeen("suggestionEvents", place, ago(2), at)).toBe(true);
    // A check-in over 90 days old: a gap for questions alone, whose events expire on their own.
    const away = { passedAt: ago(100), checkedAt: ago(91) };
    expect(gapSeen("questionEvents", away, undefined, at)).toBe(true);
    expect(gapSeen("requestEvents", away, undefined, at)).toBe(false);
    expect(
      gapSeen("questionEvents", { passedAt: ago(100), checkedAt: ago(89) }, undefined, at),
    ).toBe(false);
  });

  it("keeps a quiet outbox's place recent, so a healthy worker shows no gap after a quiet spell", async () => {
    const w = await world("gap_quiet");
    await firstRun(w);
    let shift = 0;
    const now = () => new Date(Date.now() + shift);
    const stored = new Set<string>();
    const running = await w.start(
      "default",
      { afterIdleStore: async (outbox) => void stored.add(outbox) },
      { now },
    );
    // While it runs, both outboxes go quiet for over 90 days: their place and check-in are that
    // old, and the retention ceiling removed the last events, which it had long passed.
    const long = new Date(Date.now() - 100 * day);
    await w.root
      .collection(collections.notifierState)
      .updateMany(
        { _id: { $in: ["requestEvents", "questionEvents"] } as never },
        { $set: { passedAt: long, checkedAt: long } },
      );
    await w.root.collection(collections.retentionState).insertMany([
      {
        _id: "requestEvents" as never,
        removedUpTo: new Date(long.getTime() + day / 2),
      },
      {
        _id: "questionEvents" as never,
        removedUpTo: new Date(long.getTime() + day / 2),
      },
    ]);
    // An hour on, each quiet outbox's place is stored again.
    shift = 2 * 3_600_000;
    await until(async () =>
      expect(["requestEvents", "questionEvents"].every((one) => stored.has(one))).toBe(true),
    );
    expect(await running.stop()).toBeNull();
    for (const outbox of ["requestEvents", "questionEvents"]) {
      const place = await w.state(outbox);
      expect((place?.passedAt as Date).getTime(), outbox).toBeGreaterThan(Date.now() - day);
      expect((place?.checkedAt as Date).getTime(), outbox).toBeGreaterThan(Date.now());
    }
    // The gap check, as the next one sees it: no gap for either.
    const again = await w.start("default", {}, { now });
    await again.stop();
    expect((await w.state("requestEvents"))?.gapSeenAt).toBeUndefined();
    expect((await w.state("questionEvents"))?.gapSeenAt).toBeUndefined();
  });

  it("never passes an event committed around a quiet outbox's stored place, across a restart", async () => {
    const w = await world("idle_store_restart");
    await firstRun(w);
    let before = false;
    let after = false;
    const running = await w.start(
      "default",
      {
        // Committed after the time is noted and before the wait.
        beforeIdleWait: async (outbox) => {
          if (outbox !== "requestEvents" || before) return;
          before = true;
          await w.writeRequests(1);
        },
        // Committed just after the place is stored, then a crash before it is read.
        afterIdleStore: async (outbox) => {
          if (outbox !== "requestEvents" || !before || after) return;
          after = true;
          await w.writeRequests(1);
          throw new Error("crash after storing a quiet place");
        },
      },
      { idleStoreMs: 0 },
    );
    await expect(running.failed).resolves.toMatchObject({
      message: "crash after storing a quiet place",
    });
    const again = await w.start();
    await until(async () => expect(await w.noticeCount()).toBe(2));
    await again.stop();
  });

  it("checks in when it starts", async () => {
    const w = await world("heartbeat");
    const before = new Date();
    const running = await w.start();
    await running.stop();
    expect((await w.state("heartbeat"))?.checkedAt.getTime()).toBeGreaterThanOrEqual(
      before.getTime() - 1_000,
    );
  });

  it("marks an outbox whose events the retention command removed near or past its place", async () => {
    const w = await world("gap_removed");
    await firstRun(w);
    const passedAt = (await w.state())!.passedAt as Date;
    await w.root.collection(collections.retentionState).insertMany([
      {
        _id: "requestEvents" as never,
        removedUpTo: new Date(passedAt.getTime() - day / 2),
      },
      {
        _id: "questionEvents" as never,
        removedUpTo: new Date(passedAt.getTime() - 2 * day),
      },
    ]);
    const running = await w.start();
    await running.stop();
    expect((await w.state("requestEvents"))?.gapSeenAt).toBeInstanceOf(Date);
    expect((await w.state("questionEvents"))?.gapSeenAt).toBeUndefined();
  });

  it("marks the question outbox after a check-in over 90 days old, since its events expire", async () => {
    const w = await world("gap_away");
    await firstRun(w);
    const long = new Date(Date.now() - 91 * day);
    await w.root.collection(collections.notifierState).updateMany(
      { _id: { $in: ["requestEvents", "questionEvents"] } as never },
      {
        $set: { checkedAt: long },
      },
    );
    const running = await w.start();
    await running.stop();
    expect((await w.state("questionEvents"))?.gapSeenAt).toBeInstanceOf(Date);
    expect((await w.state("requestEvents"))?.gapSeenAt).toBeUndefined();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
