import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));
// The access layer's request service: the real one, as the requests user of the test database.
const shared = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("@/lib/data/internal/privileged/request-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/data/internal/privileged/request-service")>()),
  requestService: () => shared.service,
}));
// The access log as the application has it, or, while `hung` is set, one whose insert never
// resolves, under the real time limit: a log that hangs rather than refuses.
const hang = vi.hoisted(() => ({ hung: false }));
vi.mock("@/lib/data/internal/privileged/access-log", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/data/internal/privileged/access-log")>();
  const hungLog = real.createAccessLog({
    client: {
      options: {
        credentials: { username: real.accessLogUser, source: "hung" },
      },
      db: () => ({ collection: () => ({ insertOne: () => new Promise(() => {}) }) }),
    } as never,
    database: "hung",
  });
  return { ...real, accessLog: () => (hang.hung ? hungLog : real.accessLog()) };
});
// One known object stands for a valid fresh-code proof; the proof rules are session.ts's own.
const proofCheck = vi.hoisted(() => ({ valid: Object.freeze({ proof: "valid" }) as object }));
vi.mock("@/lib/auth/session", () => ({
  sensitiveChangeFreshSeconds: 300,
  assertFreshProof: (proof: unknown) => {
    if (proof !== proofCheck.valid) throw new TypeError("Not a fresh proof.");
  },
}));

import type { FreshProof } from "@/lib/auth/session";
import { answersHiddenLine, openRequestAnswers } from "@/lib/data/access/approvals";
import {
  closeRequest,
  decideManagerStep,
  RequestChangeRefused,
  skipManagerStep,
} from "@/lib/data/access/request-changes";
import { getMyRequest } from "@/lib/data/access/requests";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";
import { createRequestService } from "@/lib/data/internal/privileged/request-service";
import { recordLimitMs } from "@/lib/data/internal/privileged/access-log";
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
import { publish, requestDoc, requestOf, written, type Published } from "./request-fixtures";
import type { TestDatabase } from "./support";

/*
 * The access log on a request's answers: opening a request for a decision records one entry about
 * the requester, for HR and for the manager alike, and the requester's own page never records.
 * While the entry can't be written, the answers are withheld, approve and reject are refused with
 * answers_hidden and nothing is written, and skip and close still work.
 */

const start = new Date("2026-12-01T09:00:00Z");
const proof = proofCheck.valid as FreshProof;
let db: TestDatabase;
let root: Db;
let org: Org;
let form: Published;
let hr: Capabilities;
let hrMember: { authUserId: string; person: Document };
let closeConnection: () => Promise<void>;

type Pending = {
  id: string;
  manager: { authUserId: string; person: Document };
  employee: { authUserId: string; person: Document };
  managerCaps: Capabilities;
};

async function pendingWithManager(): Promise<Pending> {
  const manager = await addMember(root, org, { role: "manager" });
  const employee = await addMember(root, org, {}, { managerId: manager.person._id });
  const id = await requestOf(shared.service as never, root, employee, form);
  return { id, manager, employee, managerCaps: await capsFor(sessionFor(manager.authUserId)) };
}

const entriesFor = (id: string) =>
  root.collection<Document>(collections.accessEvents).find({ ref: id }).sort({ at: 1 }).toArray();

const bindingOf = async (id: string) => {
  const row = (await requestDoc(root, id))!;
  return {
    requestId: id,
    version: Number(row.version),
    stepIndex: Number(row.step),
    stepKind: row.currentKind as "manager" | "hr",
  };
};

/** Runs `work` with the access log user unable to write, then gives the role back. */
async function withRecordingDown<T>(work: () => Promise<T>): Promise<T> {
  const role = [{ role: accessLogRole.name, db: db.name }];
  await root.command({ revokeRolesFromUser: userNames.accessLog, roles: role });
  try {
    return await work();
  } finally {
    await root.command({ grantRolesToUser: userNames.accessLog, roles: role });
  }
}

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  org = await addOrg(root);
  const connection = await db.connect("requests");
  closeConnection = () => connection.client.close();
  shared.service = createRequestService({
    client: connection.client,
    database: db.name,
    now: () => new Date(),
  });
  form = await publish(root, org, start);
  hrMember = await addMember(root, org, { role: "hr", permissions: [] });
  hr = await capsFor(sessionFor(hrMember.authUserId));
}, 180_000);

afterAll(async () => {
  await closeConnection?.();
  await db?.drop();
});

describe("opening a request's answers", () => {
  it("records each opening about the requester, by HR and by the manager alike", async () => {
    const { id, manager, employee, managerCaps } = await pendingWithManager();
    expect((await openRequestAnswers(hr, id))?.answersHidden).toBeNull();
    const opened = await openRequestAnswers(managerCaps, id);
    expect(opened?.answers).not.toBeNull();
    expect(opened?.may.approve).toBe(true);

    const entries = await entriesFor(id);
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.what).toBe("request");
      expect(entry.ref).toBe(id);
      expect(String(entry.subjectPersonId)).toBe(String(employee.person._id));
    }
    expect(entries.map((entry) => entry.viewer.authUserId)).toEqual([
      hrMember.authUserId,
      manager.authUserId,
    ]);
    expect(entries.map((entry) => entry.viewer.role)).toEqual(["hr", "manager"]);
    // Whose step it is, as the manager's page needs it once approve is off.
    expect(opened?.waitingOnViewer).toBe(true);
    expect((await openRequestAnswers(hr, id))?.waitingOnViewer).toBe(false);
  });

  it("records nothing for a viewer who may not read it, nor for the requester's own page", async () => {
    const { id, employee } = await pendingWithManager();
    const colleague = await addMember(root, org, { role: "manager" });
    expect(
      await openRequestAnswers(await capsFor(sessionFor(colleague.authUserId)), id),
    ).toBeNull();
    const own = await getMyRequest(await capsFor(sessionFor(employee.authUserId)), id);
    expect(own).not.toBeNull();
    expect(await entriesFor(id)).toEqual([]);
  });

  it("records the decision's own read with the decision's request id", async () => {
    const { id, managerCaps } = await pendingWithManager();
    await decideManagerStep(
      null,
      managerCaps,
      { ...(await bindingOf(id)), outcome: "approved" },
      { requestId: "req-decide-recorded" },
    );
    const entries = await entriesFor(id);
    expect(entries.map((entry) => entry.requestId)).toEqual(["req-decide-recorded"]);
    expect((await requestDoc(root, id))?.currentKind).toBe("hr");
  });
});

describe("while access recording is down", () => {
  it("withholds the answers and offers no approve or reject, saying why, with one fixed line", async () => {
    const { id, managerCaps } = await pendingWithManager();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const [forManager, forHr] = await withRecordingDown(async () => [
        await openRequestAnswers(managerCaps, id),
        await openRequestAnswers(hr, id),
      ]);
      // Whose step it is survives the hiding.
      expect(forManager?.waitingOnViewer).toBe(true);
      expect(forHr?.waitingOnViewer).toBe(false);
      for (const opened of [forManager, forHr]) {
        expect(opened?.answers).toBeNull();
        expect(opened?.answersHidden).toBe("recording_down");
        expect(opened?.may.approve).toBe(false);
        expect(opened?.may.reject).toBe(false);
      }
      // Close reads no answers, and stays HR's to use.
      expect(forHr?.may.close).toBe(true);
      // The failure's name beside the fixed line: the refused insert, never its message.
      expect(logged.mock.calls).toEqual([
        [answersHiddenLine, "MongoServerError"],
        [answersHiddenLine, "MongoServerError"],
      ]);
    } finally {
      logged.mockRestore();
    }
    expect(await entriesFor(id)).toEqual([]);
    // Recording resumes once the entry can be written again.
    expect((await openRequestAnswers(managerCaps, id))?.answersHidden).toBeNull();
  });

  it("refuses approve and reject with answers_hidden, writing nothing", async () => {
    const { id, managerCaps } = await pendingWithManager();
    const before = { row: await requestDoc(root, id), written: await written(root, id) };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const outcome of ["approved", "rejected"] as const) {
        const binding = { ...(await bindingOf(id)), outcome };
        const error = await withRecordingDown(() =>
          decideManagerStep(null, managerCaps, binding, { requestId: `req-${outcome}` }).then(
            () => null,
            (reason: unknown) => reason,
          ),
        );
        expect(error).toBeInstanceOf(RequestChangeRefused);
        expect((error as RequestChangeRefused).code).toBe("answers_hidden");
      }
    } finally {
      logged.mockRestore();
    }
    expect(await requestDoc(root, id)).toEqual(before.row);
    expect(await written(root, id)).toEqual(before.written);
    expect(await entriesFor(id)).toEqual([]);
  });

  it("treats a log that hangs as down: answers hidden and approve refused, within the limit", async () => {
    const { id, managerCaps } = await pendingWithManager();
    const before = { row: await requestDoc(root, id), written: await written(root, id) };
    const binding = { ...(await bindingOf(id)), outcome: "approved" as const };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    hang.hung = true;
    try {
      let started = Date.now();
      const opened = await openRequestAnswers(managerCaps, id);
      expect(Date.now() - started).toBeLessThan(recordLimitMs + 1_500);
      expect(opened?.answers).toBeNull();
      expect(opened?.answersHidden).toBe("recording_down");
      expect(opened?.may.approve).toBe(false);

      started = Date.now();
      const error = await decideManagerStep(null, managerCaps, binding, {
        requestId: "req-hung",
      }).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(Date.now() - started).toBeLessThan(recordLimitMs + 1_500);
      expect((error as RequestChangeRefused).code).toBe("answers_hidden");
      expect(logged.mock.calls).toEqual([
        [answersHiddenLine, "AccessLogTimeout"],
        [answersHiddenLine, "AccessLogTimeout"],
      ]);
    } finally {
      hang.hung = false;
      logged.mockRestore();
    }
    expect(await requestDoc(root, id)).toEqual(before.row);
    expect(await written(root, id)).toEqual(before.written);
  }, 15_000);

  it("withholds every decision's note or reason with the answers, keeping who, what and when", async () => {
    const { id, managerCaps } = await pendingWithManager();
    await decideManagerStep(
      null,
      managerCaps,
      { ...(await bindingOf(id)), outcome: "approved" },
      { requestId: "req-with-note", note: "Fine by me, cover is arranged." },
    );
    const shown = (await openRequestAnswers(hr, id))!;
    expect(shown.decisions[0]?.note).toBe("Fine by me, cover is arranged.");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const hidden = (await withRecordingDown(() => openRequestAnswers(hr, id)))!;
      expect(hidden.decisions).toEqual(
        shown.decisions.map((decision) => ({ ...decision, note: null })),
      );
      expect(hidden.decisions[0]?.outcome).toBe("approved");
      expect(hidden.decisions[0]?.deciderName).not.toBeNull();
    } finally {
      logged.mockRestore();
    }
  });

  it("records nothing for an outsider's decision, and refuses it the same way, log up or down", async () => {
    const { id } = await pendingWithManager();
    const outsider = await addMember(root, org, { role: "manager" });
    const outsiderCaps = await capsFor(sessionFor(outsider.authUserId));
    const binding = { ...(await bindingOf(id)), outcome: "approved" as const };
    const attempt = () =>
      decideManagerStep(null, outsiderCaps, binding, { requestId: "req-outsider" }).then(
        () => null,
        (reason: unknown) => (reason as RequestChangeRefused).code,
      );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const up = await attempt();
      const down = await withRecordingDown(attempt);
      expect(up).not.toBeNull();
      expect(up).not.toBe("answers_hidden");
      expect(down).toBe(up);
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
    expect(await entriesFor(id)).toEqual([]);
    expect((await requestDoc(root, id))?.currentKind).toBe("manager");
  });

  it("still lets HR close a request, and skip a manager step that has no manager", async () => {
    const closing = await pendingWithManager();
    const skipping = await pendingWithManager();
    // The requester's manager is cleared: HR may now skip the manager step.
    await root
      .collection(collections.people)
      .updateOne({ _id: skipping.employee.person._id }, { $set: { managerId: null } });
    await withRecordingDown(async () => {
      await closeRequest(proof, hr, await bindingOf(closing.id), {
        reason: "No longer needed.",
        requestId: "req-close",
      });
      await skipManagerStep(
        proof,
        hr,
        { ...(await bindingOf(skipping.id)), stepIndex: 0, stepKind: "manager" },
        { reason: "No manager to decide.", requestId: "req-skip" },
      );
    });
    expect((await requestDoc(root, closing.id))?.state).toBe("closed");
    expect((await requestDoc(root, skipping.id))?.currentKind).toBe("hr");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
