import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { collections, orgGuardIds } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";

import { createTestDatabase, unauthorized, type TestDatabase } from "./support";

/** Guard documents have string ids, which the driver's default Document typing does not allow. */
type Guard = { _id: string; version?: number; updatedAt?: Date; note?: string };

let db: TestDatabase;
let root: Db;
let admin: Db;
let peopleAdmin: Db;
let provisioner: Db;
let app: Db;

beforeAll(async () => {
  db = await createTestDatabase(import.meta.url);
  [root, admin, peopleAdmin, provisioner, app] = await Promise.all([
    db.as("root"),
    db.as("admin"),
    db.as("peopleAdmin"),
    db.as("provisioner"),
    db.as("app"),
  ]);
  // One existing event, so update and delete probes have something they would change.
  await root.collection(collections.auditEvents).insertOne(auditEvent());
});

afterAll(async () => {
  await db?.drop();
});

function auditEvent(): Document {
  return {
    at: new Date(),
    actor: { kind: "cli" },
    action: "membership.create",
    target: { type: "membership", id: "00000000-0000-4000-8000-000000000001" },
    before: null,
    after: { role: "hr" },
    requestId: "req-probe",
  };
}

describe("audit history is append-only for every user", () => {
  const writers = () =>
    [
      ["the application user", app],
      ["the people admin user", peopleAdmin],
      ["the provisioner user", provisioner],
      ["the migration user", admin],
    ] as const;

  it("lets only the people admin and provisioner users append an event (audit B7)", async () => {
    await expect(
      peopleAdmin.collection(collections.auditEvents).insertOne(auditEvent()),
    ).resolves.toHaveProperty("insertedId");
    await expect(
      provisioner.collection(collections.auditEvents).insertOne(auditEvent()),
    ).resolves.toHaveProperty("insertedId");
    await expect(
      app.collection(collections.auditEvents).insertOne(auditEvent()),
    ).rejects.toMatchObject(unauthorized);
  });

  it("keeps the history readable by the application user only", async () => {
    await expect(app.collection(collections.auditEvents).countDocuments()).resolves.toBeGreaterThan(
      0,
    );
    await expect(peopleAdmin.collection(collections.auditEvents).findOne({})).rejects.toMatchObject(
      unauthorized,
    );
  });

  type Probe = [name: string, run: (audit: ReturnType<Db["collection"]>) => Promise<unknown>];
  const probes: Probe[] = [
    ["updateOne", (audit) => audit.updateOne({}, { $set: { reason: "edited" } })],
    ["updateMany", (audit) => audit.updateMany({}, { $set: { reason: "edited" } })],
    ["replaceOne", (audit) => audit.replaceOne({}, auditEvent())],
    ["deleteOne", (audit) => audit.deleteOne({})],
    ["deleteMany", (audit) => audit.deleteMany({})],
    ["findOneAndUpdate", (audit) => audit.findOneAndUpdate({}, { $set: { reason: "edited" } })],
    ["findOneAndReplace", (audit) => audit.findOneAndReplace({}, auditEvent())],
    ["findOneAndDelete", (audit) => audit.findOneAndDelete({})],
    [
      "bulkWrite with an update",
      (audit) =>
        audit.bulkWrite([{ updateOne: { filter: {}, update: { $set: { reason: "x" } } } }]),
    ],
    ["bulkWrite with a delete", (audit) => audit.bulkWrite([{ deleteOne: { filter: {} } }])],
    ["drop", (audit) => audit.drop()],
  ];

  it.each(probes)("refuses %s for every user", async (_name, run) => {
    for (const [, user] of writers()) {
      await expect(run(user.collection(collections.auditEvents))).rejects.toMatchObject(
        unauthorized,
      );
    }
  });

  it.each([
    ["$out", { $out: collections.auditEvents }],
    ["$merge", { $merge: { into: collections.auditEvents, whenMatched: "replace" } }],
  ])("refuses an aggregation %s that rewrites the history", async (_name, stage) => {
    for (const user of [app, peopleAdmin]) {
      await expect(
        user
          .collection(collections.people)
          .aggregate([{ $match: {} }, stage])
          .toArray(),
      ).rejects.toMatchObject(unauthorized);
    }
  });
});

describe("people and memberships are written only by the people admin user", () => {
  it.each([collections.people, collections.memberships])(
    "refuses the application user an aggregation writing into %s",
    async (target) => {
      for (const stage of [
        { $out: target },
        { $merge: { into: target, whenMatched: "merge", whenNotMatched: "insert" } },
      ]) {
        await expect(
          app
            .collection(collections.people)
            .aggregate([{ $match: {} }, stage])
            .toArray(),
        ).rejects.toMatchObject(unauthorized);
      }
    },
  );

  it.each([collections.people, collections.memberships])(
    "refuses the application user bulkWrite and findOneAndUpdate on %s",
    async (name) => {
      const collection = app.collection(name);
      await expect(
        collection.bulkWrite([{ updateOne: { filter: {}, update: { $set: { version: 2 } } } }]),
      ).rejects.toMatchObject(unauthorized);
      await expect(collection.findOneAndUpdate({}, { $set: { version: 2 } })).rejects.toMatchObject(
        unauthorized,
      );
    },
  );

  it.each([collections.people, collections.memberships])(
    "refuses the people admin user any removal from %s",
    async (name) => {
      const collection = peopleAdmin.collection(name);
      await expect(collection.deleteOne({})).rejects.toMatchObject(unauthorized);
      await expect(collection.findOneAndDelete({})).rejects.toMatchObject(unauthorized);
      await expect(collection.bulkWrite([{ deleteOne: { filter: {} } }])).rejects.toMatchObject(
        unauthorized,
      );
      await expect(
        peopleAdmin
          .collection(collections.people)
          .aggregate([{ $match: {} }, { $out: name }])
          .toArray(),
      ).rejects.toMatchObject(unauthorized);
    },
  );
});

describe("organisation guards", () => {
  const guard = orgGuardIds[0];

  it("can be advanced by the people admin user", async () => {
    const guards = peopleAdmin.collection<Guard>(collections.orgGuards);
    const result = await guards.updateOne(
      { _id: guard },
      { $inc: { version: 1 }, $set: { updatedAt: new Date() } },
    );
    expect(result.matchedCount).toBe(1);
  });

  it("cannot be created by the people admin user, even through an upsert", async () => {
    const guards = peopleAdmin.collection<Guard>(collections.orgGuards);
    await expect(
      guards.updateOne(
        { _id: orgGuardIds[1], version: 999 },
        { $set: { updatedAt: new Date() } },
        { upsert: true },
      ),
    ).rejects.toMatchObject(unauthorized);
    await expect(
      guards.insertOne({ _id: guard, version: 1, updatedAt: new Date() }),
    ).rejects.toMatchObject(unauthorized);
    await expect(guards.deleteOne({ _id: guard })).rejects.toMatchObject(unauthorized);
  });

  it("are out of reach of the application user", async () => {
    const guards = app.collection<Guard>(collections.orgGuards);
    await expect(guards.findOne({ _id: guard })).rejects.toMatchObject(unauthorized);
    await expect(guards.updateOne({ _id: guard }, { $inc: { version: 1 } })).rejects.toMatchObject(
      unauthorized,
    );
  });
});

describe("permissions are written by the provisioner alone", () => {
  const grant = () => ({
    _id: "00000000-0000-4000-8000-00000000abcd",
    grants: ["people.manage"],
    grantedAt: new Date(),
    updatedAt: new Date(),
    version: 1,
  });

  it("lets the provisioner grant and revoke (an update to an empty list)", async () => {
    const permissions = provisioner.collection<{ _id: string } & Document>(collections.permissions);
    await permissions.insertOne(grant());
    await expect(
      permissions.updateOne({ _id: grant()._id }, { $set: { grants: [] }, $inc: { version: 1 } }),
    ).resolves.toMatchObject({ modifiedCount: 1 });
    await expect(permissions.deleteOne({ _id: grant()._id })).rejects.toMatchObject(unauthorized);
  });

  it.each([
    ["the application user", () => app],
    ["the people admin user", () => peopleAdmin],
  ])("refuses %s any write, but lets it read", async (_name, user) => {
    const permissions = user().collection<{ _id: string } & Document>(collections.permissions);
    await expect(permissions.findOne({})).resolves.toBeDefined();
    await expect(
      permissions.insertOne({ ...grant(), _id: "00000000-0000-4000-8000-00000000abce" }),
    ).rejects.toMatchObject(unauthorized);
    await expect(
      permissions.updateOne({}, { $set: { grants: ["people.manage"] } }),
    ).rejects.toMatchObject(unauthorized);
    await expect(permissions.deleteOne({})).rejects.toMatchObject(unauthorized);
  });
});

describe("the factor trust registry", () => {
  const entry = (_id: string) => ({
    _id,
    trustedFactorIds: ["00000000-0000-4000-8000-00000000f001"],
    updatedAt: new Date(),
    version: 1,
  });

  it("lets only the provisioner write it, and nobody remove an entry", async () => {
    const trust = provisioner.collection<{ _id: string } & Document>(collections.factorTrust);
    await trust.insertOne(entry("00000000-0000-4000-8000-00000000fa01"));
    await expect(
      trust.updateOne(
        { _id: "00000000-0000-4000-8000-00000000fa01" },
        { $set: { trustedFactorIds: [] }, $inc: { version: 1 } },
      ),
    ).resolves.toMatchObject({ modifiedCount: 1 });
    await expect(trust.deleteOne({})).rejects.toMatchObject(unauthorized);
  });

  it("lets the application user read it but never write it", async () => {
    const trust = app.collection<{ _id: string } & Document>(collections.factorTrust);
    await expect(trust.findOne({})).resolves.toBeDefined();
    await expect(
      trust.insertOne(entry("00000000-0000-4000-8000-00000000fa02")),
    ).rejects.toMatchObject(unauthorized);
    await expect(trust.updateOne({}, { $set: { trustedFactorIds: [] } })).rejects.toMatchObject(
      unauthorized,
    );
    await expect(trust.deleteOne({})).rejects.toMatchObject(unauthorized);
  });

  // The people service uses up a reset's password expiry with one update; it may not read, create
  // or remove an entry, so it cannot learn or add trusted factors.
  it("gives the people admin user update only", async () => {
    const trust = peopleAdmin.collection<{ _id: string } & Document>(collections.factorTrust);
    await expect(trust.findOne({})).rejects.toMatchObject(unauthorized);
    await expect(
      trust.insertOne(entry("00000000-0000-4000-8000-00000000fa03")),
    ).rejects.toMatchObject(unauthorized);
    await expect(trust.deleteOne({})).rejects.toMatchObject(unauthorized);
    await expect(
      trust.updateOne(
        { _id: "00000000-0000-4000-8000-00000000fa01" },
        { $unset: { passwordExpiresAt: "" } },
      ),
    ).resolves.toMatchObject({ acknowledged: true });
    // An upsert would create an entry: refused, since the user may not insert.
    await expect(
      trust.updateOne(
        { _id: "00000000-0000-4000-8000-00000000fa04" },
        { $set: { trustedFactorIds: [] } },
        { upsert: true },
      ),
    ).rejects.toMatchObject(unauthorized);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
