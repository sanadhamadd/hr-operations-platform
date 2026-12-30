import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  createRequestService,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";

import { addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import {
  as,
  codeOf,
  expectReconciled,
  http,
  maxCeiling,
  maxRounds,
  raceTimeout,
  stagger,
  peopleChange,
  publish,
  refused,
  requestDoc,
  requestOf,
  written,
  type Member,
  type Published,
} from "./request-fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * How a pending request ends other than by its deciders, on the real server: the requester
 * withdraws it, HR closes it, or HR moves on a manager step that has no active manager. Each ends
 * or moves the step it was on with one decision, so a withdraw, a close and a decision racing each
 * other leave exactly one outcome. After every test, each request in the database is checked
 * against its decisions and audit events.
 */

let db: TestDatabase;
let root: Db;
let admin: Db;
let org: Org;
let service: RequestService;
let managerFirst: Published;
let hrOnly: Published;
let boss: Member;
let hrOne: Member;
let hrTwo: Member;

const start = new Date("2027-03-01T09:00:00Z");
const reason = { reason: "Closed: the requester has left the company.", requestId: "req-close" };

const addReport = (manager: Member = boss, membership: Document = {}) =>
  addMember(root, org, membership, { managerId: manager.person._id });
const submit = (member: Member, form: Published = managerFirst) =>
  requestOf(service, root, member, form);
const doc = (id: string) => requestDoc(root, id);
const wrote = (id: string) => written(root, id);
const guardVersions = async () =>
  Object.fromEntries(
    (await root.collection<Document>(collections.orgGuards).find({}).toArray()).map((g) => [
      String(g._id),
      Number(g.version),
    ]),
  );
const close = (id: string, version: number, stepIndex: number, kind: "manager" | "hr") => ({
  requestId: id,
  version,
  stepIndex,
  stepKind: kind,
});
const skip = (id: string, version = 1) => ({
  requestId: id,
  version,
  stepIndex: 0 as const,
  stepKind: "manager" as const,
});

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const requestsDb = await db.as("requests");
  admin = await db.as("admin");
  org = await addOrg(root);
  service = createRequestService({
    client: requestsDb.client,
    database: db.name,
    now: () => start,
  });
  boss = await addMember(root, org, { role: "manager" });
  hrOne = await addMember(root, org, { role: "hr", permissions: [] });
  hrTwo = await addMember(root, org, { role: "hr", permissions: [] });
  managerFirst = await publish(root, org, start);
  hrOnly = await publish(root, org, start, true);
}, 180_000);

afterAll(async () => {
  if (admin) await expectReconciled(admin);
  await db?.drop();
});

describe("a withdraw", () => {
  it("ends the requester's request at its current step, touching no guard", async () => {
    const employee = await addReport();
    const id = await submit(employee);
    const guards = await guardVersions();
    expect(await service.withdraw(as(employee), { requestId: id, version: 1 }, http)).toEqual({
      version: 2,
    });
    expect(await doc(id)).toMatchObject({
      state: "withdrawn",
      step: null,
      currentKind: null,
      finalAt: start,
      steps: [
        { kind: "manager", state: "withdrawn" },
        { kind: "hr", state: "waiting" },
      ],
    });
    expect(
      await root.collection<Document>(collections.requestDecisions).findOne({ requestId: id }),
    ).toMatchObject({
      stepIndex: 0,
      stepKind: "manager",
      outcome: "withdrawn",
      deciderId: employee.authUserId,
      sawVersion: 1,
    });
    expect(
      await root
        .collection<Document>(collections.auditEvents)
        .findOne({ "target.id": id, action: "requests.withdrawn" }),
    ).toMatchObject({
      actor: { authUserId: employee.authUserId },
      before: { state: "pending", step: 0, stepKind: "manager" },
      after: { state: "withdrawn", step: null, outcome: "withdrawn" },
    });
    const kinds = (
      await root.collection<Document>(collections.requestEvents).find({ requestRef: id }).toArray()
    ).map((event) => event.kind);
    expect(kinds).toEqual(["submitted", "withdrawn"]);
    expect(await wrote(id)).toEqual({ decisions: 1, notes: 0, audits: 1, events: 1 });
    expect(await guardVersions()).toEqual(guards);
  });

  it("ends the HR step after the manager approved", async () => {
    const employee = await addReport();
    const id = await submit(employee);
    await service.decideManagerStep(
      as(boss),
      { requestId: id, version: 1, stepIndex: 0, stepKind: "manager", outcome: "approved" },
      http,
    );
    await service.withdraw(as(employee), { requestId: id, version: 2 }, http);
    expect(await doc(id)).toMatchObject({
      state: "withdrawn",
      steps: [
        { kind: "manager", state: "approved" },
        { kind: "hr", state: "withdrawn" },
      ],
    });
  });

  it("is the requester's alone: their manager and HR are told there is no such request", async () => {
    const employee = await addReport();
    const id = await submit(employee);
    for (const member of [boss, hrOne, await addReport()]) {
      await refused(service.withdraw(as(member), { requestId: id, version: 1 }, http), "not_found");
    }
    expect(await wrote(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
  });

  it("refuses a note, which a withdraw never stores, and writes nothing", async () => {
    const employee = await addReport();
    const id = await submit(employee);
    for (const extra of [
      { note: "Changed my mind." },
      { reason: "Changed my mind." },
      { note: "" },
    ]) {
      await refused(
        service.withdraw(as(employee), { requestId: id, version: 1 }, {
          ...http,
          ...extra,
        } as never),
        "invalid_input",
      );
    }
    expect(await wrote(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
    expect(await doc(id)).toMatchObject({ state: "pending", version: 1 });
  });

  it("answers changed for a stale version, success for a repeat, and already_decided once ended", async () => {
    const employee = await addReport();
    const id = await submit(employee);
    await service.decideManagerStep(
      as(boss),
      { requestId: id, version: 1, stepIndex: 0, stepKind: "manager", outcome: "approved" },
      http,
    );
    await refused(service.withdraw(as(employee), { requestId: id, version: 1 }, http), "changed");
    await service.withdraw(as(employee), { requestId: id, version: 2 }, http);
    expect(await service.withdraw(as(employee), { requestId: id, version: 2 }, http)).toEqual({
      version: 3,
    });
    expect(await wrote(id)).toEqual({ decisions: 2, notes: 0, audits: 2, events: 2 });

    const other = await submit(employee, hrOnly);
    await service.decideHrStep(
      as(hrOne),
      { requestId: other, version: 1, stepIndex: 0, stepKind: "hr", outcome: "approved" },
      http,
    );
    await refused(
      service.withdraw(as(employee), { requestId: other, version: 1 }, http),
      "already_decided",
    );
  });
});

describe("a close", () => {
  it("ends the request with the reason stored for the requester and kept out of the audit", async () => {
    const employee = await addReport();
    const id = await submit(employee);
    const guards = await guardVersions();
    await service.closeRequest(as(hrOne), close(id, 1, 0, "manager"), {
      ...reason,
      reason: `  ${reason.reason}  `,
    });
    expect(await doc(id)).toMatchObject({
      state: "closed",
      step: null,
      steps: [
        { kind: "manager", state: "closed" },
        { kind: "hr", state: "waiting" },
      ],
    });
    const decision = await root
      .collection<Document>(collections.requestDecisions)
      .findOne({ requestId: id });
    expect(decision).toMatchObject({ outcome: "closed", deciderId: hrOne.authUserId });
    expect(
      await root.collection<Document>(collections.requestNotes).findOne({ requestId: id }),
    ).toEqual({ _id: decision!._id, requestId: id, note: reason.reason });
    const audit = await root
      .collection<Document>(collections.auditEvents)
      .findOne({ "target.id": id, action: "requests.closed" });
    expect(audit).toMatchObject({ after: { state: "closed", outcome: "closed" } });
    expect(JSON.stringify(audit)).not.toContain("left the company");
    const kinds = (
      await root.collection<Document>(collections.requestEvents).find({ requestRef: id }).toArray()
    ).map((event) => event.kind);
    expect(kinds).toEqual(["submitted", "closed"]);
    expect(await guardVersions()).toEqual({
      ...guards,
      activePeopleManagers: guards.activePeopleManagers! + 1,
    });
  });

  it("needs a reason, an HR member and a binding that matches, and writes nothing otherwise", async () => {
    const employee = await addReport();
    const id = await submit(employee);
    for (const text of [undefined, "", "  ", "a".repeat(501), "<i>x</i>"]) {
      await refused(
        service.closeRequest(as(hrOne), close(id, 1, 0, "manager"), {
          reason: text as string,
          requestId: "r",
        }),
        "invalid_input",
      );
    }
    await refused(service.closeRequest(as(boss), close(id, 1, 0, "manager"), reason), "not_found");
    await refused(service.closeRequest(as(hrOne), close(id, 1, 1, "hr"), reason), "changed");
    await refused(service.closeRequest(as(hrOne), close(id, 2, 0, "manager"), reason), "changed");
    expect(await wrote(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
  });

  it("is never of the closer's own request, and a closer who has left can't act at all (F20)", async () => {
    const id = await submit(hrTwo, hrOnly);
    await refused(service.closeRequest(as(hrTwo), close(id, 1, 0, "hr"), reason), "not_authorized");
    await root.collection(collections.people).updateOne({ _id: hrTwo.person._id } as Document, {
      $set: { employmentStatus: "terminated", leftOn: new Date("2027-02-28") },
    });
    await refused(service.closeRequest(as(hrTwo), close(id, 1, 0, "hr"), reason), "not_authorized");
    await service.closeRequest(as(hrOne), close(id, 1, 0, "hr"), reason);
    await root.collection(collections.people).updateOne({ _id: hrTwo.person._id } as Document, {
      $set: { employmentStatus: "active" },
      $unset: { leftOn: "" },
    });
  });
});

describe("one's own request from another account of the same person", () => {
  it("is neither skipped nor closed by them, and another HR member may do both", async () => {
    // A rehire: memberships are one per person, so the request's old account is gone, but the
    // person is the same, and the service refuses by person.
    const oldAccount = "0f0c1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2c";
    const fromOldAccount = async (member: Member) => {
      const id = await submit(member);
      await root
        .collection(collections.requests)
        .updateOne({ _id: id } as Document, { $set: { requesterId: oldAccount } });
      return id;
    };
    const manager = await addMember(root, org, { role: "manager" });
    const rehired = await addReport(manager, { role: "hr", permissions: [] });
    const toSkip = await fromOldAccount(rehired);
    const toClose = await fromOldAccount(rehired);
    await root
      .collection(collections.people)
      .updateOne({ _id: rehired.person._id } as Document, { $set: { managerId: null } });
    await refused(
      service.skipManagerStep(as(rehired), skip(toSkip), { reason: "No manager.", requestId: "r" }),
      "not_authorized",
    );
    await refused(
      service.closeRequest(as(rehired), close(toClose, 1, 0, "manager"), reason),
      "not_authorized",
    );
    for (const id of [toSkip, toClose]) {
      expect(await wrote(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
    }
    await service.skipManagerStep(as(hrOne), skip(toSkip), {
      reason: "No manager.",
      requestId: "r",
    });
    await service.closeRequest(as(hrOne), close(toClose, 1, 0, "manager"), reason);
  });
});

describe("a leaver's request (F20)", () => {
  it("can't be withdrawn by them once terminated, and stays pending until HR closes it", async () => {
    const employee = await addReport();
    const id = await submit(employee);
    await root.collection(collections.people).updateOne({ _id: employee.person._id } as Document, {
      $set: { employmentStatus: "terminated", leftOn: new Date("2027-02-28") },
    });
    await refused(
      service.withdraw(as(employee), { requestId: id, version: 1 }, http),
      "not_authorized",
    );
    expect(await doc(id)).toMatchObject({ state: "pending", step: 0 });
    await service.closeRequest(as(hrOne), close(id, 1, 0, "manager"), reason);
    expect(await doc(id)).toMatchObject({ state: "closed" });
  });
});

describe("one outcome when a decision, a withdraw and a close race (F7)", () => {
  const kinds = ["approved", "withdrawn", "closed"] as const;

  /**
   * Gives one of the three a head start each round, in turn, so that each wins in some rounds. The
   * others start late by `lead`, which doubles (up to the ceiling) while the favoured one keeps
   * losing. At least 20 rounds run, and up to 60 until all three have won.
   */
  function headStart() {
    let lead = 10;
    let misses = 0;
    const wins = new Set<string>();
    return {
      wins,
      more: (round: number) => round < 20 || (wins.size < 3 && round < maxRounds),
      start<T>(round: number, index: number, work: () => Promise<T>): Promise<T> {
        const ms = index === round % 3 ? 0 : lead;
        return new Promise((resolve) => setTimeout(resolve, ms)).then(work);
      },
      saw(round: number, winner: string) {
        wins.add(winner);
        if (winner === kinds[round % 3]) return;
        misses += 1;
        if (misses >= 3 && lead < maxCeiling) {
          lead *= 2;
          misses = 0;
        }
      },
    };
  }

  it(
    "lets exactly one of an approval, a withdraw and a close win on a one-step request, and each wins",
    async () => {
      const race = headStart();
      for (let round = 0; race.more(round); round++) {
        const employee = await addReport();
        const id = await submit(employee, hrOnly);
        const results = await Promise.allSettled([
          race.start(round, 0, () =>
            service.decideHrStep(
              as(hrOne),
              { requestId: id, version: 1, stepIndex: 0, stepKind: "hr", outcome: "approved" },
              http,
            ),
          ),
          race.start(round, 1, () =>
            service.withdraw(as(employee), { requestId: id, version: 1 }, http),
          ),
          race.start(round, 2, () =>
            service.closeRequest(as(hrTwo), close(id, 1, 0, "hr"), reason),
          ),
        ]);
        const codes = results.map(codeOf);
        expect(
          codes.filter((code) => code === "ok"),
          `round ${round}: ${codes}`,
        ).toHaveLength(1);
        expect(
          codes.filter((code) => code !== "ok"),
          `round ${round}`,
        ).toEqual(["already_decided", "already_decided"]);
        const winner = kinds[codes.indexOf("ok")]!;
        race.saw(round, winner);
        expect((await doc(id))?.state, `round ${round}`).toBe(winner);
        const counts = await wrote(id);
        expect(counts, `round ${round}`).toMatchObject({ decisions: 1, audits: 1 });
        // An approval announces its step and the outcome; a withdraw or close, the outcome alone.
        expect(counts.events).toBe(winner === "approved" ? 2 : 1);
        expect(counts.notes).toBe(winner === "closed" ? 1 : 0);
      }
      expect(race.wins).toEqual(new Set(kinds));
    },
    raceTimeout,
  );

  it(
    "answers changed to a withdraw when a manager's approval wins on a two-step request, and each wins",
    async () => {
      const race = headStart();
      for (let round = 0; race.more(round); round++) {
        const employee = await addReport();
        const id = await submit(employee);
        const results = await Promise.allSettled([
          race.start(round, 0, () =>
            service.decideManagerStep(
              as(boss),
              { requestId: id, version: 1, stepIndex: 0, stepKind: "manager", outcome: "approved" },
              http,
            ),
          ),
          race.start(round, 1, () =>
            service.withdraw(as(employee), { requestId: id, version: 1 }, http),
          ),
          race.start(round, 2, () =>
            service.closeRequest(as(hrTwo), close(id, 1, 0, "manager"), reason),
          ),
        ]);
        const codes = results.map(codeOf);
        expect(
          codes.filter((code) => code === "ok"),
          `round ${round}: ${codes}`,
        ).toHaveLength(1);
        const winner = kinds[codes.indexOf("ok")]!;
        race.saw(round, winner);
        // An approval moves the request on: the withdraw, bound to the request's version, is out
        // of date (changed); the close names the step just decided (already_decided). A withdraw
        // or a close ends the request.
        expect(
          codes.filter((code) => code !== "ok"),
          `round ${round}`,
        ).toEqual(
          winner === "approved"
            ? ["changed", "already_decided"]
            : ["already_decided", "already_decided"],
        );
        expect(await doc(id), `round ${round}`).toMatchObject(
          winner === "approved" ? { state: "pending", step: 1, version: 2 } : { state: winner },
        );
        expect(await wrote(id), `round ${round}`).toMatchObject({ decisions: 1, audits: 1 });
      }
      expect(race.wins).toEqual(new Set(kinds));
    },
    raceTimeout,
  );
});

describe("a manager step with no active manager (F21)", () => {
  it.each([
    ["the manager is cleared", "people", { managerId: null }],
    ["the manager is disabled", "membership", { status: "disabled" }],
    ["the manager is terminated", "manager", { employmentStatus: "terminated", leftOn: start }],
  ] as const)("is skipped by HR with a reason when %s", async (_name, where, change) => {
    const manager = await addMember(root, org, { role: "manager" });
    const employee = await addReport(manager);
    const id = await submit(employee);
    if (where === "people") {
      await root
        .collection(collections.people)
        .updateOne({ _id: employee.person._id } as Document, { $set: change });
    } else if (where === "membership") {
      await root
        .collection(collections.memberships)
        .updateOne({ _id: manager.authUserId } as Document, { $set: change });
    } else {
      await root
        .collection(collections.people)
        .updateOne({ _id: manager.person._id } as Document, { $set: change });
    }
    await service.skipManagerStep(as(hrOne), skip(id), {
      reason: "Skipped: no manager to approve.",
      requestId: "r",
    });
    expect(await doc(id)).toMatchObject({
      state: "pending",
      step: 1,
      currentKind: "hr",
      version: 2,
      steps: [
        { kind: "manager", state: "skipped" },
        { kind: "hr", state: "pending" },
      ],
    });
    const decision = await root
      .collection<Document>(collections.requestDecisions)
      .findOne({ requestId: id });
    expect(decision).toMatchObject({ outcome: "skipped", deciderId: hrOne.authUserId });
    // The reason is stored for the requester, keyed by the decision, and kept out of the audit
    // and the outbox.
    expect(
      await root.collection<Document>(collections.requestNotes).findOne({ requestId: id }),
    ).toEqual({ _id: decision!._id, requestId: id, note: "Skipped: no manager to approve." });
    const logged = [
      ...(await root
        .collection<Document>(collections.auditEvents)
        .find({ "target.id": id })
        .toArray()),
      ...(await root
        .collection<Document>(collections.requestEvents)
        .find({ requestRef: id })
        .toArray()),
    ];
    expect(logged.some((record) => record.action === "requests.step_decided")).toBe(true);
    for (const record of logged)
      expect(JSON.stringify(record)).not.toContain("no manager to approve");
    // Skipped by HR, unlike a skip at submit: the requester is told it moved to HR.
    const events = await root
      .collection<Document>(collections.requestEvents)
      .find({ requestRef: id })
      .sort({ _id: 1 })
      .toArray();
    expect(
      events.map((event) => [event.kind, event.stepKind ?? null, event.outcome ?? null]),
    ).toEqual([
      ["submitted", null, null],
      ["step_decided", "manager", "skipped"],
    ]);
    // Whoever skipped can't decide the HR step; another HR member can.
    const hrStep = {
      requestId: id,
      version: 2,
      stepIndex: 1,
      stepKind: "hr" as const,
      outcome: "approved" as const,
    };
    await refused(service.decideHrStep(as(hrOne), hrStep, http), "not_authorized");
    await service.decideHrStep(as(hrTwo), hrStep, http);
    expect(await doc(id)).toMatchObject({ state: "approved" });
  });

  it.each([
    ["terminated", { employmentStatus: "terminated", leftOn: start }, {}],
    [
      "anonymised",
      { employmentStatus: "terminated", leftOn: start, anonymisedAt: start },
      { name: "", workEmail: "", authUserId: "" },
    ],
  ] as const)(
    "is refused when the requester is %s: only a close ends a leaver's request",
    async (_name, set, unset) => {
      const employee = await addReport();
      const id = await submit(employee);
      await root
        .collection(collections.people)
        .updateOne({ _id: employee.person._id } as Document, {
          $set: set,
          ...(Object.keys(unset).length ? { $unset: unset } : {}),
        });
      // Anyone but HR is told there is no such request, before the requester's departure is read.
      await refused(service.skipManagerStep(as(boss), skip(id), reason), "not_found");
      await refused(service.skipManagerStep(as(await addReport()), skip(id), reason), "not_found");
      const refusal = await refused(
        service.skipManagerStep(as(hrOne), skip(id), reason),
        "requester_left",
      );
      expect(refusal.message).toMatch(/close the request/);
      expect(await wrote(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
      await service.closeRequest(as(hrOne), close(id, 1, 0, "manager"), reason);
      expect(await doc(id)).toMatchObject({ state: "closed" });
    },
  );

  it("is refused while the requester has an active manager, without a reason, and to anyone but HR", async () => {
    const employee = await addReport();
    const id = await submit(employee);
    await refused(service.skipManagerStep(as(hrOne), skip(id), reason), "changed");
    await refused(
      service.skipManagerStep(as(hrOne), skip(id), { reason: "", requestId: "r" }),
      "invalid_input",
    );
    await refused(service.skipManagerStep(as(boss), skip(id), reason), "not_found");
    expect(await wrote(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
  });

  it.each([
    ["a new manager is assigned", "assign"],
    ["the disabled manager is enabled again", "enable"],
  ] as const)(
    "never lets a skip commit after %s, over 20 rounds (F21b)",
    async (_name, kind) => {
      const newBoss = await addMember(root, org, { role: "manager" });
      const race = stagger();
      for (let round = 0; race.more(round); round++) {
        const manager = await addMember(root, org, { role: "manager" });
        const employee = await addReport(manager);
        const id = await submit(employee);
        await root
          .collection(collections.memberships)
          .updateOne({ _id: manager.authUserId } as Document, { $set: { status: "disabled" } });
        const [skipped, sawDecision] = await Promise.allSettled([
          service.skipManagerStep(as(hrOne), skip(id), reason),
          race.late(round, () =>
            kind === "assign"
              ? peopleChange(
                  root,
                  id,
                  ["reportingLines", "activePeopleManagers"],
                  async (session) => {
                    await root
                      .collection(collections.people)
                      .updateOne(
                        { _id: employee.person._id } as Document,
                        { $set: { managerId: newBoss.person._id } },
                        { session } as never,
                      );
                  },
                )
              : peopleChange(root, id, ["activePeopleManagers"], async (session) => {
                  await root
                    .collection(collections.memberships)
                    .updateOne(
                      { _id: manager.authUserId } as Document,
                      { $set: { status: "active" } },
                      { session } as never,
                    );
                }),
          ),
        ]);
        const skipFirst = (sawDecision as PromiseFulfilledResult<boolean>).value;
        race.saw(skipFirst);
        expect(codeOf(skipped), `round ${round}`).toBe(skipFirst ? "ok" : "changed");
        if (!skipFirst) {
          // The manager now decides the step.
          await service.decideManagerStep(
            as(kind === "assign" ? newBoss : manager),
            { requestId: id, version: 1, stepIndex: 0, stepKind: "manager", outcome: "approved" },
            http,
          );
        }
      }
      // Both orders happened, so the test proves each.
      expect(race.orders).toEqual(new Set([true, false]));
    },
    raceTimeout,
  );
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
