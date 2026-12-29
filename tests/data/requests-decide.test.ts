import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  actingUser,
  createPeopleService,
  createPeopleServiceWithTestHooks,
} from "@/lib/data/internal/privileged/people-service";
import {
  createRequestService,
  othersOnly,
  ownOnly,
  requesterOnly,
  RequestServiceError,
  type DecisionBinding,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";
import { addressChange, leaveRequest } from "@/lib/forms/samples";

import { addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * Decisions on the real server: one outcome per step however many deciders race, the manager step
 * decided only by the requester's manager at the time of deciding, the HR step by an HR member who
 * didn't decide the manager step, and nobody deciding their own request. People changes racing a
 * decision are written here as the people service writes them: in a transaction that touches the
 * same organisation guard.
 */

let db: TestDatabase;
let root: Db;
let requestsDb: Db;
let org: Org;
let ObjectIdClass: new (hex: string) => unknown;
const idOf = (hex: string) => new ObjectIdClass(hex);

type Member = { authUserId: string; person: Document };
let boss: Member;
let hrOne: Member;
let hrTwo: Member;
let hrThree: Member;

const start = new Date("2027-03-01T09:00:00Z");
const clock = { at: start };
const http = { requestId: "req-decide" };
const as = (member: { authUserId: string }) => actingUser({ userId: member.authUserId });

function serviceWith(extra: Partial<Parameters<typeof createRequestService>[0]> = {}) {
  return createRequestService({
    client: requestsDb.client,
    database: db.name,
    now: () => clock.at,
    ...extra,
  });
}
let service: RequestService;

type Published = { formId: string; versionId: string };
let managerFirst: Published;
let hrOnly: Published;

async function publish(definition = leaveRequest): Promise<Published> {
  const formId = org.newId();
  const versionId = org.newId();
  await root.collection(collections.formVersions).insertOne({
    _id: versionId,
    formId,
    number: 1,
    title: definition.title,
    description: definition.description,
    audiences: ["all"],
    chain: [...definition.chain],
    fields: structuredClone(definition.fields),
    publishedAt: start,
  } as Document);
  await root.collection(collections.forms).insertOne({
    _id: formId,
    slug: `form-${String(formId)}`,
    status: "active",
    current: { versionId, number: 1 },
    createdAt: start,
    updatedAt: start,
  } as Document);
  return { formId: String(formId), versionId: String(versionId) };
}

const leave = { leaveType: "annual", dates: { start: "2027-03-10", end: "2027-03-12" } };
const address = {
  line1: "1 Example Street",
  city: "Madrid",
  postcode: "28001",
  country: "Spain",
  effectiveFrom: "2027-03-15",
  confirmed: true,
};

/** A member who reports to `manager` (the boss by default). */
const addReport = (manager: Member = boss, membership: Document = {}) =>
  addMember(root, org, membership, { managerId: manager.person._id });

/** Submits a request for `member` on `form` and returns its id. */
async function requestOf(member: Member, form: Published = managerFirst): Promise<string> {
  await service.saveDraft(as(member), {
    ...form,
    formVersionId: form.versionId,
    values: form === hrOnly ? address : leave,
    version: null,
  });
  const draft = await root
    .collection<Document>(collections.requestDrafts)
    .findOne({ ownerId: member.authUserId, formId: idOf(form.formId) });
  const { requestId } = await service.submit(
    as(member),
    { formId: form.formId, submitKey: String(draft!.submitKey), version: Number(draft!.version) },
    http,
  );
  return requestId;
}

const requestDoc = (id: string) =>
  root.collection<Document>(collections.requests).findOne({ _id: id as never });

const managerStep = (requestId: string, outcome: DecisionBinding["outcome"] = "approved") => ({
  requestId,
  version: 1,
  stepIndex: 0,
  stepKind: "manager" as const,
  outcome,
});
const hrStep = (
  requestId: string,
  version: number,
  stepIndex: number,
  outcome: DecisionBinding["outcome"] = "approved",
) => ({ requestId, version, stepIndex, stepKind: "hr" as const, outcome });

async function written(requestId: string) {
  return {
    decisions: await root.collection(collections.requestDecisions).countDocuments({ requestId }),
    notes: await root.collection(collections.requestNotes).countDocuments({ requestId }),
    audits: await root
      .collection(collections.auditEvents)
      .countDocuments({ action: "requests.step_decided", "target.id": requestId }),
    events: await root
      .collection(collections.requestEvents)
      .countDocuments({ requestRef: requestId, kind: { $ne: "submitted" } }),
  };
}

async function refused(work: Promise<unknown>, code: RequestServiceError["code"]) {
  const error = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(RequestServiceError);
  expect((error as RequestServiceError).code).toBe(code);
  return error as RequestServiceError;
}

const codeOf = (result: PromiseSettledResult<unknown>) =>
  result.status === "fulfilled" ? "ok" : (result.reason as RequestServiceError).code;

/**
 * A people change as the people service makes one: `change` and the guard touches in one
 * transaction, retried on a write conflict. Returns whether the step-0 decision of `requestId`
 * existed in the attempt that committed, which tells which of the two came first.
 */
async function peopleChange(
  requestId: string,
  guards: string[],
  change: (session: unknown) => Promise<void>,
): Promise<boolean> {
  const session = root.client.startSession();
  let sawDecision = false;
  try {
    await session.withTransaction(async () => {
      sawDecision =
        (await root
          .collection(collections.requestDecisions)
          .countDocuments({ requestId, stepIndex: 0 }, { session })) > 0;
      await change(session);
      for (const guard of guards) {
        await root
          .collection(collections.orgGuards)
          .updateOne(
            { _id: guard } as Document,
            { $inc: { version: 1 }, $set: { updatedAt: new Date() } },
            { session },
          );
      }
    });
  } finally {
    await session.endSession();
  }
  return sawDecision;
}

/** The most rounds a race runs, and the highest its delay ceiling goes. */
const maxRounds = 60;
const maxCeiling = 2_560;
/** A race's timeout: every round at the highest delay, with a second for each round's own work. */
const raceTimeout = maxRounds * (maxCeiling + 1_000);

/**
 * Spaces the two sides of a race so that each commits first in some rounds, however fast or slow
 * the runner. The change being raced starts late by a delay cycled over the rounds, from none up to
 * a ceiling; while the action keeps losing, the ceiling doubles, up to 2.56 s. At least 20 rounds
 * run, and up to 60 until both orders have happened, which the test then checks: a race that saw
 * only one order would prove only one.
 */
function stagger() {
  let ceiling = 40;
  let losses = 0;
  const orders = new Set<boolean>();
  return {
    orders,
    more: (round: number) => round < 20 || (orders.size < 2 && round < maxRounds),
    late<T>(round: number, work: () => Promise<T>): Promise<T> {
      const ms = ceiling * [0, 0.05, 0.125, 0.25, 0.5, 1][round % 6]!;
      return new Promise((resolve) => setTimeout(resolve, ms)).then(work);
    },
    /** Records which side committed first: true when the action did. */
    saw(actionFirst: boolean) {
      orders.add(actionFirst);
      losses = actionFirst ? 0 : losses + 1;
      if (losses >= 6 && ceiling < maxCeiling) {
        ceiling *= 2;
        losses = 0;
      }
    },
  };
}

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  requestsDb = await db.as("requests");
  org = await addOrg(root);
  ObjectIdClass = (org.newId() as object).constructor as new (hex: string) => unknown;
  boss = await addMember(root, org, { role: "manager" });
  hrOne = await addMember(root, org, { role: "hr", permissions: [] });
  hrTwo = await addMember(root, org, { role: "hr", permissions: [] });
  hrThree = await addMember(root, org, { role: "hr", permissions: [] });
  service = serviceWith();
  managerFirst = await publish();
  hrOnly = await publish(addressChange);
}, 180_000);

afterAll(async () => {
  await db?.drop();
});

describe("a request through its steps", () => {
  it("moves on when the manager approves, and ends approved when HR approves", async () => {
    const employee = await addReport();
    const id = await requestOf(employee);
    expect(await service.decideManagerStep(as(boss), managerStep(id), http)).toEqual({
      version: 2,
    });
    expect(await requestDoc(id)).toMatchObject({
      state: "pending",
      step: 1,
      currentKind: "hr",
      version: 2,
      steps: [
        { kind: "manager", state: "approved" },
        { kind: "hr", state: "pending" },
      ],
    });
    expect(await requestDoc(id)).not.toHaveProperty("finalAt");

    clock.at = new Date(start.getTime() + 60_000);
    await service.decideHrStep(as(hrOne), hrStep(id, 2, 1), { requestId: "req-hr" });
    clock.at = start;
    expect(await requestDoc(id)).toMatchObject({
      state: "approved",
      step: null,
      currentKind: null,
      version: 3,
      finalAt: new Date(start.getTime() + 60_000),
      steps: [
        { kind: "manager", state: "approved" },
        { kind: "hr", state: "approved" },
      ],
    });
    const decisions = await root
      .collection<Document>(collections.requestDecisions)
      .find({ requestId: id })
      .sort({ stepIndex: 1 })
      .toArray();
    expect(decisions.map((d) => [d.stepKind, d.outcome, d.deciderId, d.sawVersion])).toEqual([
      ["manager", "approved", boss.authUserId, 1],
      ["hr", "approved", hrOne.authUserId, 2],
    ]);
    const kinds = (
      await root.collection<Document>(collections.requestEvents).find({ requestRef: id }).toArray()
    ).map((event) => [event.kind, event.stepKind ?? null]);
    expect(kinds).toEqual([
      ["submitted", null],
      ["step_decided", "manager"],
      ["step_decided", "hr"],
      ["approved", null],
    ]);
    const audit = await root.collection<Document>(collections.auditEvents).findOne({
      action: "requests.step_decided",
      "target.id": id,
      "actor.authUserId": hrOne.authUserId,
    });
    expect(audit).toMatchObject({
      actor: { kind: "person", personId: hrOne.person._id, role: "hr" },
      target: { type: "request", id },
      before: { state: "pending", step: 1, stepKind: "hr" },
      after: { state: "approved", step: null, stepKind: "hr", outcome: "approved" },
      requestId: "req-hr",
    });
  });

  it("ends rejected at the manager step with the reason stored for the requester, and never in the audit", async () => {
    const employee = await addReport();
    const id = await requestOf(employee);
    const reason = "The team is short that week; please pick other dates.";
    await service.decideManagerStep(as(boss), managerStep(id, "rejected"), {
      note: `  ${reason}  `,
      requestId: "req-reject",
    });
    expect(await requestDoc(id)).toMatchObject({
      state: "rejected",
      step: null,
      currentKind: null,
      steps: [
        { kind: "manager", state: "rejected" },
        { kind: "hr", state: "waiting" },
      ],
    });
    const decision = await root
      .collection<Document>(collections.requestDecisions)
      .findOne({ requestId: id });
    // The note is keyed by its decision, which is how the requester's read pairs them.
    expect(
      await root.collection<Document>(collections.requestNotes).findOne({ requestId: id }),
    ).toEqual({ _id: decision!._id, requestId: id, note: reason });
    const audit = await root
      .collection<Document>(collections.auditEvents)
      .findOne({ action: "requests.step_decided", "target.id": id });
    expect(JSON.stringify(audit)).not.toContain("short");
    expect(await written(id)).toEqual({ decisions: 1, notes: 1, audits: 1, events: 2 });
  });

  it("stores an approval's optional note, and refuses a reject with no reason or a bad note, writing nothing", async () => {
    const employee = await addReport();
    const id = await requestOf(employee);
    for (const note of [
      undefined,
      "",
      "   ",
      "\u200b",
      "a".repeat(501),
      "<b>no</b>",
      "line\u0007",
    ]) {
      await refused(
        service.decideManagerStep(as(boss), managerStep(id, "rejected"), { note, requestId: "r" }),
        "invalid_input",
      );
    }
    expect(await written(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
    await service.decideManagerStep(as(boss), managerStep(id), {
      note: "Enjoy it.\nSee you after.",
      requestId: "r",
    });
    expect(
      (await root.collection<Document>(collections.requestNotes).findOne({ requestId: id }))?.note,
    ).toBe("Enjoy it.\nSee you after.");
  });

  it("lets HR decide an HR-only request, and a top-of-organisation request after its skip", async () => {
    const employee = await addReport();
    const id = await requestOf(employee, hrOnly);
    await service.decideHrStep(as(hrOne), hrStep(id, 1, 0, "rejected"), {
      note: "Please use the new address form.",
      requestId: "r",
    });
    expect(await requestDoc(id)).toMatchObject({ state: "rejected", version: 2 });

    // The skipped step names no decider, so it keeps no HR member from the HR step.
    const top = await addMember(root, org);
    const skipped = await requestOf(top);
    await service.decideHrStep(as(hrOne), hrStep(skipped, 1, 1), http);
    expect(await requestDoc(skipped)).toMatchObject({ state: "approved" });
  });

  it("refuses a malformed binding or HTTP request id before reading anything", async () => {
    const employee = await addReport();
    const id = await requestOf(employee);
    const good = managerStep(id);
    for (const binding of [
      { ...good, requestId: "nope" },
      { ...good, version: 0 },
      { ...good, stepIndex: 2 },
      { ...good, stepKind: "hr" },
      { ...good, outcome: "maybe" },
    ]) {
      await refused(
        service.decideManagerStep(as(boss), binding as DecisionBinding, http),
        "invalid_input",
      );
    }
    await refused(service.decideManagerStep(as(boss), good, { requestId: "a b" }), "invalid_input");
    expect(await written(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
  });
});

describe("one outcome per step (F6)", () => {
  it("lets exactly one of three HR members' concurrent decisions win, over 20 rounds", async () => {
    const outcomes = ["approved", "rejected", "approved"] as const;
    for (let round = 0; round < 20; round++) {
      const employee = await addReport();
      const id = await requestOf(employee, hrOnly);
      const results = await Promise.allSettled(
        [hrOne, hrTwo, hrThree].map((member, index) =>
          service.decideHrStep(as(member), hrStep(id, 1, 0, outcomes[index]), {
            note: "Decided.",
            requestId: "r",
          }),
        ),
      );
      const codes = results.map(codeOf);
      expect(
        codes.filter((code) => code === "ok"),
        `round ${round}`,
      ).toHaveLength(1);
      expect(
        codes.filter((code) => code !== "ok"),
        `round ${round}`,
      ).toEqual(["already_decided", "already_decided"]);
      expect(await written(id), `round ${round}`).toEqual({
        decisions: 1,
        notes: 1,
        audits: 1,
        events: 2,
      });
      expect((await requestDoc(id))?.version).toBe(2);
    }
  });

  it("answers the manager's own concurrent repeats of one decision with success, writing one", async () => {
    const employee = await addReport();
    const id = await requestOf(employee);
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => service.decideManagerStep(as(boss), managerStep(id), http)),
    );
    expect(results.map(codeOf)).toEqual(Array(5).fill("ok"));
    expect(await written(id)).toEqual({ decisions: 1, notes: 0, audits: 1, events: 1 });
  });
});

describe("nobody decides their own request (F8)", () => {
  it("refuses a manager-step or HR-step decision on one's own request, by account or by person", async () => {
    // An HR member's own HR-only request.
    const id = await requestOf(hrOne, hrOnly);
    await refused(service.decideHrStep(as(hrOne), hrStep(id, 1, 0), http), "not_authorized");

    // A request made from an earlier account of the same person (a rehire: memberships are one per
    // person, so the old account is gone) is still refused, by the person.
    const fromOldAccount = await requestOf(hrTwo, hrOnly);
    await root.collection(collections.requests).updateOne({ _id: fromOldAccount } as Document, {
      $set: { requesterId: "0f0c1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b" },
    });
    await refused(
      service.decideHrStep(as(hrTwo), hrStep(fromOldAccount, 1, 0), http),
      "not_authorized",
    );

    // An HR member with no manager: their manager-first request skips to the HR step, which they
    // still can't decide.
    const hrManager = await addMember(root, org, { role: "hr", permissions: [] });
    const own = await requestOf(hrManager);
    await refused(service.decideHrStep(as(hrManager), hrStep(own, 1, 1), http), "not_authorized");
    expect(await written(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
  });
});

describe("the manager step's decider is the manager now", () => {
  it("is nobody on a chain with no manager step: the requester's manager is told not found", async () => {
    const employee = await addReport();
    const id = await requestOf(employee, hrOnly);
    const missing = "5f0c1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
    const absent = await refused(
      service.decideManagerStep(as(boss), managerStep(missing), http),
      "not_found",
    );
    // Pending, then ended: never changed or already_decided, which would show it exists.
    const pending = await refused(
      service.decideManagerStep(as(boss), managerStep(id), http),
      "not_found",
    );
    await service.decideHrStep(as(hrOne), hrStep(id, 1, 0), http);
    const ended = await refused(
      service.decideManagerStep(as(boss), managerStep(id, "rejected"), { note: "No.", ...http }),
      "not_found",
    );
    expect([pending.message, ended.message]).toEqual([absent.message, absent.message]);
    expect(await written(id)).toMatchObject({ decisions: 1, audits: 1 });
  });

  it.each([
    ["terminated", { employmentStatus: "terminated", leftOn: new Date("2027-02-28") }, {}],
    [
      "anonymised",
      {
        employmentStatus: "terminated",
        leftOn: new Date("2027-02-28"),
        anonymisedAt: new Date("2027-03-01"),
      },
      { name: "", workEmail: "", authUserId: "" },
    ],
  ] as const)(
    "is nobody once the requester is %s: their manager is told not found",
    async (_name, set, unset) => {
      const employee = await addReport();
      const id = await requestOf(employee);
      await root
        .collection(collections.people)
        .updateOne({ _id: employee.person._id } as Document, {
          $set: set,
          ...(Object.keys(unset).length ? { $unset: unset } : {}),
        });
      await refused(service.decideManagerStep(as(boss), managerStep(id), http), "not_found");
      expect(await requestDoc(id)).toMatchObject({ state: "pending", step: 0, version: 1 });
      expect(await written(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
    },
  );

  it("answers anyone else not_found, exactly as for a missing request (F13)", async () => {
    const employee = await addReport();
    const id = await requestOf(employee);
    const colleague = await addReport();
    const otherManager = await addMember(root, org, { role: "manager" });
    const missing = "5f0c1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
    for (const member of [colleague, otherManager, hrOne]) {
      const existing = await refused(
        service.decideManagerStep(as(member), managerStep(id), http),
        "not_found",
      );
      const absent = await refused(
        service.decideManagerStep(as(member), managerStep(missing), http),
        "not_found",
      );
      expect(existing.message).toBe(absent.message);
    }
    // An employee at the HR step is not found too.
    await refused(service.decideHrStep(as(colleague), hrStep(id, 1, 0), http), "not_found");
    expect(await written(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
  });

  it("follows a reassignment: the new manager decides, the old one is not found", async () => {
    const newBoss = await addMember(root, org, { role: "manager" });
    const employee = await addReport();
    const id = await requestOf(employee);
    await root.collection(collections.people).updateOne({ _id: employee.person._id } as Document, {
      $set: { managerId: newBoss.person._id },
    });
    await refused(service.decideManagerStep(as(boss), managerStep(id), http), "not_found");
    await service.decideManagerStep(as(newBoss), managerStep(id), http);
  });

  it(
    "never lets an old manager's approval commit after a reassignment, over 20 rounds (F9)",
    async () => {
      const newBoss = await addMember(root, org, { role: "manager" });
      const race = stagger();
      for (let round = 0; race.more(round); round++) {
        const employee = await addReport();
        const id = await requestOf(employee);
        const [decision, sawDecision] = await Promise.allSettled([
          service.decideManagerStep(as(boss), managerStep(id), http),
          race.late(round, () =>
            peopleChange(id, ["reportingLines", "activePeopleManagers"], async (session) => {
              await root
                .collection(collections.people)
                .updateOne(
                  { _id: employee.person._id } as Document,
                  { $set: { managerId: newBoss.person._id } },
                  { session } as never,
                );
            }),
          ),
        ]);
        expect(sawDecision.status, `round ${round}`).toBe("fulfilled");
        const decisionFirst = (sawDecision as PromiseFulfilledResult<boolean>).value;
        race.saw(decisionFirst);
        // The approval commits only if it came first; after the reassignment it is not found.
        expect(codeOf(decision), `round ${round}`).toBe(decisionFirst ? "ok" : "not_found");
      }
      // Both orders happened, so the test proves each.
      expect(race.orders).toEqual(new Set([true, false]));
    },
    raceTimeout,
  );

  it.each([
    // A disabled member can't act at all; a demoted one is no longer the step's decider.
    ["disabled", { status: "disabled" }, ["activePeopleManagers"], "not_authorized"],
    ["demoted", { role: "employee" }, ["activePeopleManagers"], "not_found"],
  ] as const)(
    "never lets a manager's decision commit after they are %s, over 20 rounds (F10)",
    async (_name, change, guards, after) => {
      const race = stagger();
      for (let round = 0; race.more(round); round++) {
        // The change here touches activePeopleManagers alone, the guard every people-service
        // write ends with, so the race shows that guard holds on its own. The real service
        // touches reportingLines as well (leaveManagement), which the people-service cases show.
        const manager = await addMember(root, org, { role: "manager" });
        const employee = await addReport(manager);
        const id = await requestOf(employee);
        const [decision, sawDecision] = await Promise.allSettled([
          service.decideManagerStep(as(manager), managerStep(id), http),
          race.late(round, () =>
            peopleChange(id, [...guards], async (session) => {
              await root
                .collection(collections.memberships)
                .updateOne({ _id: manager.authUserId } as Document, { $set: change }, {
                  session,
                } as never);
            }),
          ),
        ]);
        const decisionFirst = (sawDecision as PromiseFulfilledResult<boolean>).value;
        race.saw(decisionFirst);
        expect(codeOf(decision), `round ${round}`).toBe(decisionFirst ? "ok" : after);
      }
      expect(race.orders).toEqual(new Set([true, false]));
    },
    raceTimeout,
  );

  it(
    "never lets a manager's decision commit after they are terminated, over 20 rounds (F10)",
    async () => {
      const race = stagger();
      for (let round = 0; race.more(round); round++) {
        const manager = await addMember(root, org, { role: "manager" });
        const employee = await addReport(manager);
        const id = await requestOf(employee);
        const [decision, sawDecision] = await Promise.allSettled([
          service.decideManagerStep(as(manager), managerStep(id), http),
          race.late(round, () =>
            peopleChange(id, ["reportingLines", "activePeopleManagers"], async (session) => {
              await root
                .collection(collections.people)
                .updateOne(
                  { _id: manager.person._id } as Document,
                  { $set: { employmentStatus: "terminated", leftOn: new Date("2027-02-28") } },
                  { session } as never,
                );
            }),
          ),
        ]);
        const decisionFirst = (sawDecision as PromiseFulfilledResult<boolean>).value;
        race.saw(decisionFirst);
        // A terminated manager can't act at all.
        expect(codeOf(decision), `round ${round}`).toBe(decisionFirst ? "ok" : "not_authorized");
      }
      expect(race.orders).toEqual(new Set([true, false]));
    },
    raceTimeout,
  );
});

describe("a decision racing the real people service", () => {
  // The people service as the application runs it, with its Supabase calls stubbed. Every write
  // it makes ends by touching activePeopleManagers, which a manager decision touches too, so the
  // two can't both commit on one snapshot: the later one is retried and reads the earlier.
  const auth = {
    inviteByEmail: async () => "",
    ban: async () => {},
    unban: async () => {},
    endSessions: async () => {},
  };
  const membershipVersion = async (member: Member) =>
    Number(
      (
        await root
          .collection<Document>(collections.memberships)
          .findOne({ _id: member.authUserId } as Document)
      )?.version,
    );
  async function setUp() {
    const peopleAdmin = await db.as("peopleAdmin");
    const hrAdmin = await addMember(root, org, { role: "hr", permissions: ["people.manage"] });
    const manager = await addMember(root, org, { role: "manager" });
    const successor = await addMember(root, org, { role: "manager" });
    const employee = await addReport(manager);
    const id = await requestOf(employee);
    const managerOfEmployee = async () =>
      (
        await root
          .collection<Document>(collections.people)
          .findOne({ _id: employee.person._id } as Document)
      )?.managerId;
    return { peopleAdmin, hrAdmin, manager, successor, id, managerOfEmployee };
  }

  it("commits first while a demotion is held open, and the demotion is retried after it", async () => {
    const { peopleAdmin, hrAdmin, manager, successor, id, managerOfEmployee } = await setUp();
    let attempts = 0;
    let paused!: () => void;
    const holding = new Promise<void>((resolve) => (paused = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    // The demotion's first attempt is held inside its transaction, its snapshot taken.
    const people = createPeopleServiceWithTestHooks(
      { client: peopleAdmin.client, database: db.name, auth },
      {
        attempt: () => {
          attempts += 1;
        },
        afterGuard: async () => {
          if (attempts > 1) return;
          paused();
          await released;
        },
      },
    );
    const demoting = people.setRole(
      as(hrAdmin),
      manager.authUserId,
      await membershipVersion(manager),
      "employee",
      { reassignTo: String(successor.person._id) },
    );
    await holding;
    expect(await service.decideManagerStep(as(manager), managerStep(id), http)).toEqual({
      version: 2,
    });
    release();
    await demoting;
    // The held attempt ran into the decision's guard touch and was run again, after it.
    expect(attempts).toBe(2);
    expect(await requestDoc(id)).toMatchObject({ step: 1, currentKind: "hr" });
    expect(await managerOfEmployee()).toEqual(successor.person._id);
  });

  // Behavioural checks of what the decision's guards rely on; the source scan in
  // people-writes-guard.test.ts is the tripwire for writes added later.
  it.each([
    ["a job-title change", "employee", "title", 0],
    ["a disable", "employee", "disable", 0],
    ["a termination", "employee", "terminate", 1],
    ["a manager's disable, handing over their report", "manager", "disable", 1],
  ] as const)(
    "moves activePeopleManagers on %s, and reportingLines as stated",
    async (_name, who, change, lines) => {
      const { peopleAdmin, hrAdmin, manager, successor } = await setUp();
      const target = who === "manager" ? manager : await addReport(manager);
      const people = createPeopleService({ client: peopleAdmin.client, database: db.name, auth });
      const guards = async () => {
        const rows = await root.collection<Document>(collections.orgGuards).find({}).toArray();
        const of = (id: string) => Number(rows.find((row) => String(row._id) === id)?.version ?? 0);
        return { managers: of("activePeopleManagers"), lines: of("reportingLines") };
      };
      const before = await guards();
      const personId = String(target.person._id);
      if (change === "title") {
        await people.updatePerson(as(hrAdmin), personId, 1, { jobTitle: "Senior analyst" });
      } else if (change === "disable") {
        await people.disable(as(hrAdmin), target.authUserId, 1, {
          reassignTo: String(successor.person._id),
        });
      } else {
        await people.terminate(as(hrAdmin), personId, 1, { leftOn: new Date() });
      }
      expect(await guards()).toEqual({
        managers: before.managers + 1,
        lines: before.lines + lines,
      });
    },
  );

  it("is not found once a demotion has committed, and the new manager decides", async () => {
    const { peopleAdmin, hrAdmin, manager, successor, id, managerOfEmployee } = await setUp();
    const people = createPeopleService({ client: peopleAdmin.client, database: db.name, auth });
    await people.setRole(
      as(hrAdmin),
      manager.authUserId,
      await membershipVersion(manager),
      "employee",
      {
        reassignTo: String(successor.person._id),
      },
    );
    expect(await managerOfEmployee()).toEqual(successor.person._id);
    await refused(service.decideManagerStep(as(manager), managerStep(id), http), "not_found");
    expect(await written(id)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
    await service.decideManagerStep(as(successor), managerStep(id), http);
  });
});

describe("the HR step's decider", () => {
  it("is never whoever decided the manager step (F11)", async () => {
    // A manager who is also an HR member decides their report's manager step.
    const hrManager = await addMember(root, org, { role: "hr", permissions: [] });
    const employee = await addReport(hrManager);
    const id = await requestOf(employee);
    await service.decideManagerStep(as(hrManager), managerStep(id), http);
    await refused(service.decideHrStep(as(hrManager), hrStep(id, 2, 1), http), "not_authorized");
    expect(await written(id)).toMatchObject({ decisions: 1 });
    await service.decideHrStep(as(hrTwo), hrStep(id, 2, 1), http);
    expect(await requestDoc(id)).toMatchObject({ state: "approved" });
  });

  it("must be an HR member: a manager at the HR step is not found", async () => {
    const employee = await addReport();
    const id = await requestOf(employee, hrOnly);
    await refused(service.decideHrStep(as(boss), hrStep(id, 1, 0), http), "not_found");
  });
});

describe("a binding the request has moved past (F23)", () => {
  it("answers changed for a stale version, success for an identical repeat, and already_decided otherwise", async () => {
    const employee = await addReport();
    const id = await requestOf(employee);
    // The HR step isn't current yet: the HR page's binding doesn't match.
    await refused(service.decideHrStep(as(hrOne), hrStep(id, 1, 1), http), "changed");
    await service.decideManagerStep(as(boss), managerStep(id), http);
    // A page opened before the manager's decision is now stale.
    await refused(service.decideHrStep(as(hrOne), hrStep(id, 1, 1), http), "changed");
    // The manager's identical repeat is a success that writes nothing.
    expect(await service.decideManagerStep(as(boss), managerStep(id), http)).toEqual({
      version: 2,
    });
    expect(await written(id)).toEqual({ decisions: 1, notes: 0, audits: 1, events: 1 });
    // A different outcome for the same step is already decided.
    await refused(
      service.decideManagerStep(as(boss), managerStep(id, "rejected"), { note: "No.", ...http }),
      "already_decided",
    );
    await service.decideHrStep(as(hrOne), hrStep(id, 2, 1), http);
    await refused(service.decideHrStep(as(hrTwo), hrStep(id, 2, 1), http), "already_decided");
    await refused(service.decideHrStep(as(hrTwo), hrStep(id, 3, 1), http), "already_decided");
  });
});

describe("what a decision writes", () => {
  it("changes no person, membership or form, and touches the step's guards (F24)", async () => {
    const employee = await addReport();
    const id = await requestOf(employee);
    const snapshot = async () => ({
      people: await root.collection(collections.people).find({}).sort({ _id: 1 }).toArray(),
      memberships: await root
        .collection(collections.memberships)
        .find({})
        .sort({ _id: 1 })
        .toArray(),
      forms: await root.collection(collections.forms).find({}).sort({ _id: 1 }).toArray(),
      versions: await root.collection(collections.formVersions).find({}).sort({ _id: 1 }).toArray(),
    });
    const guards = async () =>
      Object.fromEntries(
        (await root.collection<Document>(collections.orgGuards).find({}).toArray()).map((g) => [
          String(g._id),
          Number(g.version),
        ]),
      );
    const before = await snapshot();
    const g0 = await guards();
    await service.decideManagerStep(as(boss), managerStep(id), http);
    const g1 = await guards();
    expect(g1).toEqual({
      ...g0,
      reportingLines: g0.reportingLines! + 1,
      activePeopleManagers: g0.activePeopleManagers! + 1,
    });
    await service.decideHrStep(as(hrOne), hrStep(id, 2, 1), http);
    expect(await guards()).toEqual({ ...g1, activePeopleManagers: g1.activePeopleManagers! + 1 });
    expect(await snapshot()).toEqual(before);
  });
});

describe("the daily decision limit", () => {
  it("refuses a decision past the limit and writes nothing for it", async () => {
    const limited = serviceWith({ dailyDecisionLimit: 2 });
    const member = await addMember(root, org, { role: "hr", permissions: [] });
    const ids = [];
    for (let index = 0; index < 3; index++) ids.push(await requestOf(await addReport(), hrOnly));
    await limited.decideHrStep(as(member), hrStep(ids[0]!, 1, 0), http);
    await limited.decideHrStep(as(member), hrStep(ids[1]!, 1, 0), http);
    await refused(limited.decideHrStep(as(member), hrStep(ids[2]!, 1, 0), http), "rate_limited");
    expect(await written(ids[2]!)).toEqual({ decisions: 0, notes: 0, audits: 0, events: 0 });
    // Another member is not affected.
    const fresh = await addMember(root, org, { role: "hr", permissions: [] });
    await limited.decideHrStep(as(fresh), hrStep(ids[2]!, 1, 0), http);
  });
});

describe("the service's methods", () => {
  it("are each in exactly one of othersOnly, requesterOnly and ownOnly", () => {
    const methods = Object.keys(service).sort();
    const listed = [...othersOnly, ...requesterOnly, ...ownOnly];
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual(methods);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
