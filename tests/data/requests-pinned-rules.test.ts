import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  createRequestService,
  defaultDailyDecisionLimit,
  defaultDailySaveLimit,
  draftLifetimeMs,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";

import { addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import {
  as,
  http,
  publish,
  refused,
  requestOf,
  type Member,
  type Published,
} from "./request-fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * Rules of the forms design that held in the code but that no test would have caught breaking:
 * the daily limits and the draft lifetime as the design states them, the HR step kept from the
 * manager step's decider by person, leave days counted in UTC, nothing on a request expiring on
 * its own, and nothing reading the outbox, so nothing is sent.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
let clock: { at: Date };
let service: RequestService;
let managerFirst: Published;
let hrTwo: Member;

const start = new Date("2027-03-01T09:00:00Z");

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const requestsDb = await db.as("requests");
  org = await addOrg(root);
  clock = { at: start };
  service = createRequestService({
    client: requestsDb.client,
    database: db.name,
    now: () => clock.at,
  });
  hrTwo = await addMember(root, org, { role: "hr", permissions: [] });
  managerFirst = await publish(root, org, start);
}, 180_000);

afterAll(async () => {
  await db?.drop();
});

describe("the limits the design states (defaults F and G)", () => {
  it("are 200 draft saves and 500 decisions a day", () => {
    expect(defaultDailySaveLimit).toBe(200);
    expect(defaultDailyDecisionLimit).toBe(500);
  });

  it("keep a draft 30 days after its last save", () => {
    expect(draftLifetimeMs).toBe(30 * 24 * 60 * 60 * 1000);
  });
});

describe("the HR step's decider (decision 3)", () => {
  it("is never the manager step's decider, even from another account of the same person", async () => {
    // A manager who is also in HR decides their report's manager step.
    const hrManager = await addMember(root, org, { role: "hr", permissions: [] });
    const employee = await addMember(root, org, {}, { managerId: hrManager.person._id });
    const id = await requestOf(service, root, employee, managerFirst);
    await service.decideManagerStep(
      as(hrManager),
      { requestId: id, version: 1, stepIndex: 0, stepKind: "manager", outcome: "approved" },
      { ...http, freshCodeChecked: true },
    );
    // That decision now names an earlier account of the same person: a rehire, whose old account
    // is gone. Only the person still matches.
    await root
      .collection(collections.requestDecisions)
      .updateOne({ requestId: id, stepIndex: 0 } as Document, {
        $set: { deciderId: "0f0c1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b" },
      });
    const hrStep = {
      requestId: id,
      version: 2,
      stepIndex: 1,
      stepKind: "hr" as const,
      outcome: "approved" as const,
    };
    await refused(service.decideHrStep(as(hrManager), hrStep, http), "not_authorized");
    expect(
      await root.collection(collections.requestDecisions).countDocuments({ requestId: id }),
    ).toBe(1);
    await service.decideHrStep(as(hrTwo), hrStep, http);
  });
});

describe("leave days (default K)", () => {
  const leaveFrom = async (member: Member, at: string, day: string) => {
    clock.at = new Date(at);
    try {
      return await service.saveDraft(as(member), {
        formId: managerFirst.formId,
        formVersionId: managerFirst.versionId,
        values: { leaveType: "annual", dates: { start: day, end: day } },
        version: null,
      });
    } finally {
      clock.at = start;
    }
  };

  it("are UTC days: before 03:00 in Riyadh, tomorrow is still the next UTC day", async () => {
    const boss = await addMember(root, org, { role: "manager" });
    // 22:30 UTC on 1 March is 01:30 on 2 March in Riyadh. The leave form starts tomorrow at the
    // earliest: in UTC that is 2 March, which a Riyadh day would refuse as today.
    const late = await addMember(root, org, {}, { managerId: boss.person._id });
    await expect(leaveFrom(late, "2027-03-01T22:30:00Z", "2027-03-02")).resolves.toMatchObject({
      version: 1,
    });
    // At 00:30 UTC on 2 March, 2 March is today, so it is refused.
    const early = await addMember(root, org, {}, { managerId: boss.person._id });
    await refused(leaveFrom(early, "2027-03-02T00:30:00Z", "2027-03-02"), "invalid_input");
  });
});

describe("a request (decision 5)", () => {
  it("has nothing that expires on its own: no TTL on the request, its record, decisions or events", async () => {
    for (const name of [
      collections.requests,
      collections.requestRecords,
      collections.requestDecisions,
      collections.requestEvents,
    ]) {
      const indexes = await root.collection(name).indexes();
      // The collection exists, with at least its id index, so the check reads something.
      expect(indexes.length, name).toBeGreaterThan(0);
      for (const index of indexes) {
        expect(index.expireAfterSeconds, `${name} ${String(index.name)}`).toBeUndefined();
      }
    }
  });
});

describe("the outbox (decision 10)", () => {
  /** Every source file under src, as a path from the project root. */
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.(ts|tsx|mjs|js)$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [path] : [];
    });

  it("is only ever inserted into, so nothing is sent from it yet", () => {
    const root = process.cwd();
    const named = sources(join(root, "src")).filter((path) =>
      readFileSync(path, "utf8").includes("requestEvents"),
    );
    // Its name, its migrations and grants, the transaction's handle, and the service that inserts.
    expect(named.map((path) => relative(root, path)).sort()).toEqual([
      "src/lib/data/internal/collections.ts",
      "src/lib/data/internal/migrations/0023-forms-and-requests.ts",
      "src/lib/data/internal/migrations/0027-notifications.ts",
      "src/lib/data/internal/migrations/0028-step-decided-outcome.ts",
      "src/lib/data/internal/notifier/recipients.ts",
      "src/lib/data/internal/privileged/request-service.ts",
      "src/lib/data/internal/privileged/transaction.ts",
      "src/lib/data/internal/retention.ts",
      "src/lib/data/internal/security/roles.ts",
    ]);
    const read = (path: string) => readFileSync(join(root, path), "utf8");
    // The transaction's outbox handle can only insert.
    const handle = read("src/lib/data/internal/privileged/transaction.ts");
    expect(handle).toMatch(/requestEvents: Pick<Handle, "insertOne">;/);
    expect(handle).toMatch(/requestEvents: insertOnly\(collections\.requestEvents\),/);
    // And the service only ever inserts through it.
    const service = read("src/lib/data/internal/privileged/request-service.ts");
    const uses = service.match(/requestEvents\.?\w*/g) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    expect(new Set(uses)).toEqual(new Set(["requestEvents.insertOne"]));
    // The recipient rules name the outbox only as a rule's key, never as a collection.
    const rules = read("src/lib/data/internal/notifier/recipients.ts");
    expect(rules).not.toMatch(/collections\.requestEvents|collection\(\s*["']requestEvents/);
  });

  it("has no mail or notice package to send with", () => {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const packages = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    expect(
      packages.filter((name) =>
        /mail|smtp|sendgrid|postmark|resend|twilio|client-ses|client-sns|web-push|firebase-admin/i.test(
          name,
        ),
      ),
    ).toEqual([]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
