import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  createRequestService,
  type DecisionBinding,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";

import { addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import {
  as,
  codeOf,
  expectReconciled,
  http,
  peopleChange,
  publish,
  raceTimeout,
  requestDoc,
  requestOf,
  stagger,
  written,
  type Member,
  type Published,
} from "./request-fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * Races of deciders on one step, beyond the three HR members the decision tests use: two and five
 * HR members at the HR step, the manager's own approve and reject sent together at the manager
 * step, and an HR member terminated while their decision runs. Each step ends with one decision,
 * one audit event and its outbox events; a decision racing a termination either commits first or
 * is refused after.
 */

let db: TestDatabase;
let root: Db;
let admin: Db;
let org: Org;
let service: RequestService;
let managerFirst: Published;
let hrOnly: Published;
let boss: Member;
const hrMembers: Member[] = [];

const start = new Date("2027-03-01T09:00:00Z");
const note = { note: "Decided.", requestId: "req-race" };

const addReport = (manager: Member = boss) =>
  addMember(root, org, {}, { managerId: manager.person._id });
const step = (
  requestId: string,
  kind: "manager" | "hr",
  outcome: DecisionBinding["outcome"],
): DecisionBinding => ({ requestId, version: 1, stepIndex: 0, stepKind: kind, outcome });
/** Approve and reject in turn, `count` of them. */
const mixed = (count: number): DecisionBinding["outcome"][] =>
  Array.from({ length: count }, (_, index) => (index % 2 === 0 ? "approved" : "rejected"));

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
  for (let i = 0; i < 5; i++)
    hrMembers.push(await addMember(root, org, { role: "hr", permissions: [] }));
  managerFirst = await publish(root, org, start);
  hrOnly = await publish(root, org, start, true);
}, 180_000);

afterAll(async () => {
  if (admin) await expectReconciled(admin);
  await db?.drop();
});

describe("one outcome per step, however many decide at once (F6)", () => {
  it.each([2, 5])(
    "lets exactly one of %i HR members' concurrent approvals and rejections win, over 20 rounds",
    async (count) => {
      const outcomes = mixed(count);
      for (let round = 0; round < 20; round++) {
        const id = await requestOf(service, root, await addReport(), hrOnly);
        const results = await Promise.allSettled(
          hrMembers
            .slice(0, count)
            .map((member, index) =>
              service.decideHrStep(as(member), step(id, "hr", outcomes[index]!), note),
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
        ).toEqual(Array(count - 1).fill("already_decided"));
        // A final decision writes its step's event and the request's final event.
        expect(await written(root, id), `round ${round}`).toEqual({
          decisions: 1,
          notes: 1,
          audits: 1,
          events: 2,
        });
        expect((await requestDoc(root, id))?.version, `round ${round}`).toBe(2);
      }
    },
    raceTimeout,
  );

  it.each([2, 5])(
    "lets one of the manager's %i concurrent approvals and rejections win at the manager step, over 20 rounds",
    async (count) => {
      const outcomes = mixed(count);
      for (let round = 0; round < 20; round++) {
        const id = await requestOf(service, root, await addReport(), managerFirst);
        const results = await Promise.allSettled(
          outcomes.map((outcome) =>
            service.decideManagerStep(as(boss), step(id, "manager", outcome), note),
          ),
        );
        const decision = await root
          .collection<Document>(collections.requestDecisions)
          .find({ requestId: id, deciderId: { $ne: null } })
          .toArray();
        expect(decision, `round ${round}`).toHaveLength(1);
        const won = decision[0]!.outcome as string;
        // The manager's posts of the winning outcome are one decision repeated: each a success.
        // The other outcome finds the step decided.
        expect(results.map(codeOf), `round ${round}`).toEqual(
          outcomes.map((outcome) => (outcome === won ? "ok" : "already_decided")),
        );
        expect(await written(root, id), `round ${round}`).toEqual({
          decisions: 1,
          notes: 1,
          audits: 1,
          // An approval moves the request on to HR; a rejection ends it, with its final event.
          events: won === "approved" ? 1 : 2,
        });
        expect(await requestDoc(root, id), `round ${round}`).toMatchObject(
          won === "approved" ? { state: "pending", step: 1, version: 2 } : { state: "rejected" },
        );
      }
    },
    raceTimeout,
  );
});

describe("one outcome when a decision is held open while another commits (F6)", () => {
  it("answers already decided to the held one, writing one decision, over 20 rounds", async () => {
    // The overlap is made, not left to timing: the first decider's transaction is held after its
    // checks have passed and before it writes, while a second decider's decision commits. The
    // first then meets the step already decided.
    for (let round = 0; round < 20; round++) {
      const id = await requestOf(service, root, await addReport(), hrOnly);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let reached!: () => void;
      const firstOpen = new Promise<void>((resolve) => (reached = resolve));
      let holds = 0;
      const holding = createRequestService({
        client: (await db.as("requests")).client,
        database: db.name,
        now: () => start,
        beforeDecisionWritten: async (requestId) => {
          if (requestId !== id || holds++ > 0) return;
          reached();
          await held;
        },
      });
      const first = holding.decideHrStep(as(hrMembers[0]!), step(id, "hr", "approved"), note);
      await firstOpen;
      // The second commits while the first is open.
      await holding.decideHrStep(as(hrMembers[1]!), step(id, "hr", "rejected"), note);
      release();
      const [result] = await Promise.allSettled([first]);
      expect(codeOf(result!), `round ${round}`).toBe("already_decided");
      expect(await written(root, id), `round ${round}`).toEqual({
        decisions: 1,
        notes: 1,
        audits: 1,
        events: 2,
      });
      expect(await requestDoc(root, id), `round ${round}`).toMatchObject({
        state: "rejected",
        version: 2,
      });
    }
  });
});

describe("an HR member terminated while deciding (F10)", () => {
  it(
    "never lets their decision commit after the termination, over 20 rounds",
    async () => {
      const race = stagger();
      for (let round = 0; race.more(round); round++) {
        const hr = await addMember(root, org, { role: "hr", permissions: [] });
        const id = await requestOf(service, root, await addReport(), hrOnly);
        const [decision, sawDecision] = await Promise.allSettled([
          service.decideHrStep(as(hr), step(id, "hr", "approved"), http),
          race.late(round, () =>
            // A termination as the people service writes one: it touches both guards.
            peopleChange(root, id, ["reportingLines", "activePeopleManagers"], async (session) => {
              await root
                .collection(collections.people)
                .updateOne(
                  { _id: hr.person._id } as Document,
                  { $set: { employmentStatus: "terminated", leftOn: new Date("2027-02-28") } },
                  { session } as never,
                );
            }),
          ),
        ]);
        const decisionFirst = (sawDecision as PromiseFulfilledResult<boolean>).value;
        race.saw(decisionFirst);
        // A terminated member can't act at all.
        expect(codeOf(decision), `round ${round}`).toBe(decisionFirst ? "ok" : "not_authorized");
        expect(await written(root, id), `round ${round}`).toMatchObject({
          decisions: decisionFirst ? 1 : 0,
        });
      }
      // Both orders happened, so the test proves each.
      expect(race.orders).toEqual(new Set([true, false]));
    },
    raceTimeout,
  );
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
