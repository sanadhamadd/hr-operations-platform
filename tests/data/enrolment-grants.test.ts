import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { hashEnrolmentCode } from "@/lib/data/internal/enrolment-grants";
import { createProvisioner, type Provisioner } from "@/lib/data/internal/provisioner/provisioner";
import { seedOrganisation } from "@/lib/data/internal/seed/seed";

import { createTestDatabase, unauthorized, validationFailed, type TestDatabase } from "./support";

/*
 * The provisioner's enrolment grants: written only by the provisioner, never changed or removed,
 * dated by the database's own clock, and holding a code's hash but never the code. Each issuing
 * path is checked here: a new hr membership, the bootstrap command, and a completed reset.
 */

const hour = 3_600_000;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type World = { db: TestDatabase; root: Db; provisioner: Provisioner; member: Member };
type Member = (role: "hr" | "manager" | "employee") => Promise<{ userId: string; code?: string }>;

let sequence = 0;
const uuid = () => `00000000-0000-4000-8000-${(++sequence).toString().padStart(12, "0")}`;
const requestId = () => `22222222-2222-4222-8222-${(++sequence).toString().padStart(12, "0")}`;

/** A seeded database with a provisioner, and a way to give a seeded person an account. */
async function world(tag?: string): Promise<World> {
  const db = await createTestDatabase(import.meta.url, tag ? { tag } : {});
  const root = await db.as("root");
  await seedOrganisation(inject("mongoRootUrl"), db.name, {});
  const provisioner = createProvisioner({
    client: (await db.as("provisioner")).client,
    database: db.name,
  });
  const member: Member = async (role) => {
    const holder = await root.collection(collections.people).findOne({
      authUserId: { $exists: false },
      managerId: { $ne: null },
    });
    const userId = uuid();
    const { enrolmentCode } = await provisioner.setMembership(userId, {
      personId: String(holder!._id),
      role,
    });
    return { userId, ...(enrolmentCode ? { code: enrolmentCode } : {}) };
  };
  return { db, root, provisioner, member };
}

let main: World;
const opened: TestDatabase[] = [];

beforeAll(async () => {
  main = await world();
  opened.push(main.db);
});

afterAll(async () => {
  await Promise.all(opened.map((db) => db.drop()));
});

const grantsOf = (userId: string, root = main.root) =>
  root
    .collection<Document>(collections.enrolmentGrants)
    .find({ authUserId: userId })
    .sort({ createdAt: -1, _id: -1 })
    .toArray();

const grantEvents = (userId: string, root = main.root) =>
  root
    .collection<Document>(collections.auditEvents)
    .find({ action: "membership.enrolment_grant", "target.id": userId })
    .sort({ at: 1, _id: 1 })
    .toArray();

/** A grant as the provisioner would write it, with the given fields changed. */
const grant = (change: Document = {}) => {
  const createdAt = new Date();
  return {
    authUserId: uuid(),
    codeHash: "a".repeat(64),
    reason: "bootstrap",
    issuedBy: "none",
    createdAt,
    allowedUntil: new Date(createdAt.getTime() + 4 * hour),
    ...change,
  };
};

describe("the grants' validator", () => {
  const insert = async (document: Document) =>
    (await main.db.as("provisioner"))
      .collection<Document>(collections.enrolmentGrants)
      .insertOne(document);

  it("takes a grant dated now with a four-hour window", async () => {
    await expect(insert(grant())).resolves.toMatchObject({ acknowledged: true });
  });

  const dated = (shift: number) => {
    const createdAt = new Date(Date.now() + shift);
    return grant({ createdAt, allowedUntil: new Date(createdAt.getTime() + 4 * hour) });
  };

  it.each([
    ["an hour in the past", -hour],
    ["just past the clock tolerance", -30_000],
  ])("refuses a createdAt %s, so no grant is dated back past a reset", async (_case, shift) => {
    await expect(insert(dated(shift))).rejects.toMatchObject(validationFailed);
  });

  it("leaves a createdAt ahead of the clock to the read side", async () => {
    // A transaction's $$NOW can trail the clock, so the validator bounds createdAt only from below.
    await expect(insert(dated(hour))).resolves.toMatchObject({ acknowledged: true });
  });

  it.each([
    ["a window other than four hours", { allowedUntil: new Date(Date.now() + 5 * hour) }],
    ["a reason the provisioner never issues", { reason: "enable" }],
    ["an issuer that is neither an account nor none", { issuedBy: "someone" }],
    ["a hash that is not sha-256 hex", { codeHash: "A".repeat(64) }],
    ["the code itself beside its hash", { code: "0".repeat(32) }],
  ])("refuses %s", async (_case, change) => {
    await expect(insert(grant(change))).rejects.toMatchObject(validationFailed);
  });
});

describe("the grants' privileges", () => {
  it("let the provisioner insert and read, and no role change or remove a grant", async () => {
    const { userId } = await main.member("hr");
    for (const user of ["provisioner", "peopleAdmin", "app", "admin"] as const) {
      const grants = (await main.db.as(user)).collection<Document>(collections.enrolmentGrants);
      await expect(
        grants.updateOne({ authUserId: userId }, { $set: { reason: "bootstrap" } }),
      ).rejects.toMatchObject(unauthorized);
      await expect(grants.deleteOne({ authUserId: userId })).rejects.toMatchObject(unauthorized);
    }
  });

  it("refuse an insert by any role but the provisioner", async () => {
    for (const user of ["peopleAdmin", "app", "admin"] as const) {
      const grants = (await main.db.as(user)).collection<Document>(collections.enrolmentGrants);
      await expect(grants.insertOne(grant())).rejects.toMatchObject(unauthorized);
    }
  });

  it("give the people admin no read either", async () => {
    const grants = (await main.db.as("peopleAdmin")).collection(collections.enrolmentGrants);
    await expect(grants.findOne({})).rejects.toMatchObject(unauthorized);
  });

  it("are indexed for the newest grant of an account", async () => {
    const indexes = await main.root.collection(collections.enrolmentGrants).indexes();
    expect(indexes).toContainEqual(
      expect.objectContaining({ key: { authUserId: 1, createdAt: -1, _id: -1 } }),
    );
  });
});

describe("a new hr membership", () => {
  it("comes with a provision grant whose code is returned once and stored only as a hash", async () => {
    const { userId, code } = await main.member("hr");
    expect(code).toMatch(/^[0-9a-f]{32}$/);
    const [stored] = await grantsOf(userId);
    expect(stored).toMatchObject({
      reason: "provision",
      issuedBy: "none",
      codeHash: hashEnrolmentCode(code!),
    });
    expect((stored.allowedUntil as Date).getTime() - (stored.createdAt as Date).getTime()).toBe(
      4 * hour,
    );
    const [event] = await grantEvents(userId);
    expect(event).toMatchObject({
      actor: { kind: "cli" },
      after: { grantId: String(stored._id), reason: "provision", issuedBy: "none" },
    });
    expect(event.after).not.toHaveProperty("replaces");
    // The membership's own events and the grant's share the request id.
    const created = await main.root
      .collection(collections.auditEvents)
      .findOne({ action: "membership.create", "target.id": userId });
    expect(created!.requestId).toBe(event.requestId);
  });

  it(
    "is issued after the database has been idle, when a transaction's $$NOW trails the clock",
    {
      timeout: 60_000,
    },
    async () => {
      const idle = await world("idle");
      opened.push(idle.db);
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      const { userId, code } = await idle.member("hr");
      expect(code).toMatch(/^[0-9a-f]{32}$/);
      expect(await grantsOf(userId, idle.root)).toHaveLength(1);
    },
  );

  it.each(["manager", "employee"] as const)("as %s comes with none", async (role) => {
    const { userId, code } = await main.member(role);
    expect(code).toBeUndefined();
    expect(await grantsOf(userId)).toEqual([]);
  });

  it("does not come with one on a promotion, which needs the bootstrap command", async () => {
    const { userId } = await main.member("manager");
    const result = await main.provisioner.setMembership(userId, { role: "hr" });
    expect(result).not.toHaveProperty("enrolmentCode");
    expect(await grantsOf(userId)).toEqual([]);
  });
});

describe("the bootstrap command", () => {
  it("issues a grant named for the operator, replacing the earlier one", async () => {
    const { userId } = await main.member("hr");
    const { userId: operator } = await main.member("hr");
    const [provision] = await grantsOf(userId);
    const { enrolmentCode } = await main.provisioner.enrolmentGrant(userId, operator, []);
    const [newest] = await grantsOf(userId);
    expect(newest).toMatchObject({
      reason: "bootstrap",
      issuedBy: operator,
      codeHash: hashEnrolmentCode(enrolmentCode),
    });
    const events = await grantEvents(userId);
    expect(events.at(-1)).toMatchObject({
      after: { grantId: String(newest._id), replaces: String(provision._id), issuedBy: operator },
    });
  });

  it("orders grants by createdAt, then _id", async () => {
    const { userId } = await main.member("hr");
    const { userId: operator } = await main.member("hr");
    await main.provisioner.enrolmentGrant(userId, operator, []);
    await main.provisioner.enrolmentGrant(userId, operator, []);
    const grants = await grantsOf(userId);
    expect(grants.map((stored) => stored.reason)).toEqual(["bootstrap", "bootstrap", "provision"]);
    const [first, second] = grants;
    expect(
      first.createdAt > second.createdAt ||
        (first.createdAt.getTime() === second.createdAt.getTime() && first._id > second._id),
    ).toBe(true);
  });

  it("refuses a member with a trusted authenticator, but not a registry id with no factor", async () => {
    const { userId } = await main.member("hr");
    const { userId: operator } = await main.member("hr");
    const factor = uuid();
    await main.provisioner.trustFactors(userId, [factor]);
    const before = (await grantsOf(userId)).length;
    await expect(main.provisioner.enrolmentGrant(userId, operator, [factor])).rejects.toMatchObject(
      { code: "conflict" },
    );
    expect(await grantsOf(userId)).toHaveLength(before);
    // The trusted id's factor is gone in Auth: the member has nothing to sign in with.
    await expect(main.provisioner.enrolmentGrant(userId, operator, [])).resolves.toMatchObject({
      enrolmentCode: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });

  it.each([
    ["a manager", "manager", "not_authorized"],
    ["a disabled HR member", "disabled", "not_authorized"],
  ] as const)("refuses %s", async (_case, kind, code) => {
    const { userId: operator } = await main.member("hr");
    const { userId } = await main.member(kind === "manager" ? "manager" : "hr");
    if (kind === "disabled") await main.provisioner.setMembership(userId, { status: "disabled" });
    await expect(main.provisioner.enrolmentGrant(userId, operator, [])).rejects.toMatchObject({
      code,
    });
  });

  it("refuses to run without an operator while another HR member exists", async () => {
    const { userId } = await main.member("hr");
    await main.member("hr");
    await expect(main.provisioner.enrolmentGrant(userId, null, [])).rejects.toMatchObject({
      code: "not_authorized",
    });
  });

  it("refuses the member as their own operator", async () => {
    const { userId } = await main.member("hr");
    await expect(main.provisioner.enrolmentGrant(userId, userId, [])).rejects.toMatchObject({
      code: "self_change",
    });
  });
});

describe("a completed reset", () => {
  it("issues a reset grant, and the request issues none", async () => {
    const { userId } = await main.member("hr");
    const { userId: operator } = await main.member("hr");
    const id = requestId();
    const requested = await main.provisioner.authenticatorReset(userId, operator, {
      stage: "requested",
      requestId: id,
      factorIds: [],
    });
    expect(requested).toEqual({});
    expect((await grantsOf(userId)).map((stored) => stored.reason)).toEqual(["provision"]);
    const { enrolmentCode } = await main.provisioner.authenticatorReset(userId, operator, {
      stage: "completed",
      requestId: id,
      factorsRemoved: 0,
    });
    const [newest] = await grantsOf(userId);
    expect(newest).toMatchObject({
      reason: "reset",
      issuedBy: operator,
      codeHash: hashEnrolmentCode(enrolmentCode!),
    });
    expect((await grantEvents(userId)).at(-1)).toMatchObject({ requestId: id });
  });
});

describe("the sole HR member", () => {
  let sole: World;
  let userId: string;

  beforeAll(async () => {
    sole = await world("sole");
    opened.push(sole.db);
    ({ userId } = await sole.member("hr"));
    // Members of other roles do not count as operators.
    await sole.member("manager");
  });

  it("gets a bootstrap grant with no operator, issued by none", async () => {
    const { enrolmentCode } = await sole.provisioner.enrolmentGrant(userId, null, []);
    const [newest] = await grantsOf(userId, sole.root);
    expect(newest).toMatchObject({
      reason: "bootstrap",
      issuedBy: "none",
      codeHash: hashEnrolmentCode(enrolmentCode),
    });
  });

  it("is reset with no operator, recorded as a bootstrap", async () => {
    const id = requestId();
    await sole.provisioner.authenticatorReset(userId, null, {
      stage: "requested",
      requestId: id,
      factorIds: [],
    });
    await sole.provisioner.authenticatorReset(userId, null, {
      stage: "completed",
      requestId: id,
      factorsRemoved: 0,
    });
    const events = await sole.root
      .collection(collections.auditEvents)
      .find({ requestId: id })
      .toArray();
    expect(events.map((event) => event.action).sort()).toEqual([
      "membership.authenticator_reset",
      "membership.authenticator_reset_requested",
      "membership.enrolment_grant",
    ]);
    for (const event of events.filter((one) => one.action !== "membership.enrolment_grant")) {
      expect(event.after).toMatchObject({
        operator: "none",
        operatorDeclared: false,
        bootstrap: true,
      });
    }
    expect((await grantsOf(userId, sole.root))[0]).toMatchObject({
      reason: "reset",
      issuedBy: "none",
    });
  });

  it("needs an operator once a second HR member exists", async () => {
    const { userId: second } = await sole.member("hr");
    expect(second).toMatch(uuidPattern);
    await expect(sole.provisioner.enrolmentGrant(userId, null, [])).rejects.toMatchObject({
      code: "not_authorized",
    });
    await expect(
      sole.provisioner.authenticatorReset(userId, null, {
        stage: "requested",
        requestId: requestId(),
        factorIds: [],
      }),
    ).rejects.toMatchObject({ code: "not_authorized" });
  });
});

describe("a code", () => {
  it("appears in no audit event and in no stored grant", async () => {
    const { userId, code } = await main.member("hr");
    const { userId: operator } = await main.member("hr");
    const { enrolmentCode } = await main.provisioner.enrolmentGrant(userId, operator, []);
    const codes = [code!, enrolmentCode];
    const stored = JSON.stringify([
      await main.root.collection(collections.auditEvents).find({ "target.id": userId }).toArray(),
      await grantsOf(userId),
    ]);
    for (const one of codes) {
      expect(stored).not.toContain(one);
      // The event never carries the hash either; only the grant does.
      const events = JSON.stringify(await grantEvents(userId));
      expect(events).not.toContain(hashEnrolmentCode(one));
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
