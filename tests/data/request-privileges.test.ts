import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";

import { createTestDatabase, unauthorized, type TestDatabase } from "./support";

/*
 * What each user can do to forms and requests, on the real server: a submitted request's parts are
 * never changed by the web application's users, forms are written only by the publisher, and the
 * retention command changes answers and notes only.
 */

let db: TestDatabase;
let root: Db;
let app: Db;
let requests: Db;
let forms: Db;
let retention: Db;
let contentAdmin: Db;

const day = new Date("2026-12-28T00:00:00Z");
const requestId = randomUUID();
// The tests may not import the driver, so new ObjectIds come from the class of one the driver made.
let ObjectIdClass: new () => unknown;
const objectId = () => new ObjectIdClass();
let formId: unknown;
let versionId: unknown;

const documents: Record<string, () => Document> = {
  [collections.forms]: () => ({
    _id: objectId(),
    slug: `form-${randomUUID().slice(0, 8)}`,
    status: "active",
    current: { versionId, number: 1 },
    createdAt: day,
    updatedAt: day,
  }),
  [collections.formVersions]: () => ({
    _id: objectId(),
    formId,
    number: Math.floor(Math.random() * 1_000_000) + 2,
    title: "Equipment request",
    description: "",
    audiences: ["all"],
    chain: ["hr"],
    fields: [{ key: "item", label: "Item", type: "text", required: true, maxLength: 50 }],
    publishedAt: day,
  }),
  [collections.requestDrafts]: () => ({
    _id: randomUUID(),
    formId: objectId(),
    formVersionId: versionId,
    ownerId: randomUUID(),
    values: {},
    version: 1,
    submitKey: "0".repeat(32),
    updatedAt: day,
    expiresAt: day,
  }),
  [collections.requestRecords]: () => ({
    _id: randomUUID(),
    formId,
    formVersionId: versionId,
    formNumber: 1,
    requesterId: randomUUID(),
    requesterPersonId: objectId(),
    submittedAt: day,
  }),
  [collections.requestAnswers]: () => ({ _id: randomUUID(), values: { item: "Laptop" } }),
  [collections.requestDecisions]: () => ({
    _id: objectId(),
    requestId: randomUUID(),
    stepIndex: 0,
    stepKind: "hr",
    outcome: "approved",
    deciderId: randomUUID(),
    deciderPersonId: objectId(),
    sawVersion: 1,
    at: day,
  }),
  [collections.requestNotes]: () => ({ _id: objectId(), requestId, note: "Approved." }),
  [collections.requests]: () => ({
    _id: randomUUID(),
    formId,
    formVersionId: versionId,
    chain: ["hr"],
    requesterId: randomUUID(),
    requesterPersonId: objectId(),
    state: "pending",
    step: 0,
    currentKind: "hr",
    steps: [{ kind: "hr", state: "pending" }],
    submitKey: randomUUID().replaceAll("-", ""),
    version: 1,
    submittedAt: day,
    updatedAt: day,
  }),
  [collections.dailyCounts]: () => ({
    _id: randomUUID().replaceAll("-", "").repeat(2),
    count: 1,
    expiresAt: day,
  }),
  [collections.requestEvents]: () => ({
    _id: objectId(),
    requestRef: requestId,
    kind: "submitted",
    at: day,
  }),
};

const requestCollections = Object.keys(documents);
/** One existing document in each collection, so update and remove probes have a target. */
const existing: Record<string, Document> = {};

beforeAll(async () => {
  db = await createTestDatabase(import.meta.url);
  [root, app, requests, forms, retention, contentAdmin] = await Promise.all([
    db.as("root"),
    db.as("app"),
    db.as("requests"),
    db.as("forms"),
    db.as("retention"),
    db.as("contentAdmin"),
  ]);
  const { insertedId } = await root.collection("idSource").insertOne({});
  ObjectIdClass = insertedId.constructor as new () => unknown;
  formId = objectId();
  versionId = objectId();
  for (const name of requestCollections) {
    existing[name] = documents[name]!();
    await root.collection(name).insertOne(existing[name]!);
  }
});

afterAll(async () => {
  await db?.drop();
});

const byId = (name: string) => ({ _id: existing[name]!._id });
const probes = (user: () => Db, name: string) => ({
  insert: () => user().collection(name).insertOne(documents[name]!()),
  update: () =>
    user()
      .collection(name)
      .updateOne(byId(name), { $set: { expiresAt: day } }),
  remove: () => user().collection(name).deleteOne(byId(name)),
});

describe("a submitted request's parts", () => {
  const insertOnly = [
    collections.requestRecords,
    collections.requestAnswers,
    collections.requestDecisions,
    collections.requestNotes,
    collections.requestEvents,
  ];

  it.each(insertOnly)(
    "%s: the request user may insert but never change or remove",
    async (name) => {
      const probe = probes(() => requests, name);
      await expect(probe.insert()).resolves.toHaveProperty("insertedId");
      await expect(probe.update()).rejects.toMatchObject(unauthorized);
      await expect(probe.remove()).rejects.toMatchObject(unauthorized);
    },
  );

  it("are changed by the retention user only in answers and notes, which it can't add or remove", async () => {
    for (const name of [collections.requestAnswers, collections.requestNotes]) {
      const probe = probes(() => retention, name);
      await expect(probe.update()).resolves.toMatchObject({ matchedCount: 1 });
      await expect(probe.insert()).rejects.toMatchObject(unauthorized);
      await expect(probe.remove()).rejects.toMatchObject(unauthorized);
    }
    for (const name of [
      collections.requestRecords,
      collections.requestDecisions,
      collections.requests,
      collections.forms,
    ]) {
      const probe = probes(() => retention, name);
      await expect(probe.insert()).rejects.toMatchObject(unauthorized);
      await expect(probe.update()).rejects.toMatchObject(unauthorized);
      await expect(probe.remove()).rejects.toMatchObject(unauthorized);
    }
  });

  it("let the retention user remove an outbox event, and never add or change one", async () => {
    const probe = probes(() => retention, collections.requestEvents);
    await expect(probe.insert()).rejects.toMatchObject(unauthorized);
    await expect(probe.update()).rejects.toMatchObject(unauthorized);
    await expect(probe.remove()).resolves.toMatchObject({ deletedCount: 1 });
  });

  it("let the retention user remove a draft, and the request user remove one, but no one else", async () => {
    await expect(
      probes(() => retention, collections.requestDrafts).remove(),
    ).resolves.toMatchObject({ deletedCount: 1 });
    const draft = documents[collections.requestDrafts]!();
    await root.collection(collections.requestDrafts).insertOne(draft);
    await expect(
      app.collection(collections.requestDrafts).deleteOne({ _id: draft._id }),
    ).rejects.toMatchObject(unauthorized);
    await expect(
      requests.collection(collections.requestDrafts).deleteOne({ _id: draft._id }),
    ).resolves.toMatchObject({ deletedCount: 1 });
  });
});

describe("the application user", () => {
  it.each(requestCollections)("writes nothing to %s", async (name) => {
    const probe = probes(() => app, name);
    await expect(probe.insert()).rejects.toMatchObject(unauthorized);
    await expect(probe.update()).rejects.toMatchObject(unauthorized);
    await expect(probe.remove()).rejects.toMatchObject(unauthorized);
  });

  it("can't read drafts, daily counts or the request outbox", async () => {
    for (const name of [
      collections.requestDrafts,
      collections.dailyCounts,
      collections.requestEvents,
    ]) {
      await expect(app.collection(name).findOne({})).rejects.toMatchObject(unauthorized);
    }
    await expect(app.collection(collections.requestAnswers).findOne({})).resolves.toBeTruthy();
  });
});

describe("forms", () => {
  it("are written only by the form user, whose versions can't change", async () => {
    await expect(probes(() => forms, collections.forms).insert()).resolves.toHaveProperty(
      "insertedId",
    );
    await expect(
      forms.collection(collections.forms).updateOne(byId(collections.forms), {
        $set: { status: "retired" },
      }),
    ).resolves.toMatchObject({ matchedCount: 1 });
    await expect(probes(() => forms, collections.formVersions).insert()).resolves.toHaveProperty(
      "insertedId",
    );
    await expect(
      forms.collection(collections.formVersions).updateOne(byId(collections.formVersions), {
        $set: { title: "Changed" },
      }),
    ).rejects.toMatchObject(unauthorized);
    await expect(probes(() => forms, collections.formVersions).remove()).rejects.toMatchObject(
      unauthorized,
    );
    for (const user of [requests, contentAdmin]) {
      await expect(
        user.collection(collections.forms).updateOne(byId(collections.forms), {
          $set: { status: "active" },
        }),
      ).rejects.toMatchObject(unauthorized);
      await expect(user.collection(collections.forms).findOne({})).resolves.toBeTruthy();
    }
  });

  it("let the form user read departments, to check an audience, but never change one", async () => {
    const departments = forms.collection(collections.departments);
    await expect(departments.find({}).toArray()).resolves.toBeInstanceOf(Array);
    await expect(
      departments.insertOne({ _id: objectId(), name: "Made up" } as never),
    ).rejects.toMatchObject(unauthorized);
    await expect(departments.updateMany({}, { $set: { name: "Changed" } })).rejects.toMatchObject(
      unauthorized,
    );
  });

  it("give the form user no access to any request", async () => {
    for (const name of requestCollections.filter(
      (name) => name !== collections.forms && name !== collections.formVersions,
    )) {
      await expect(forms.collection(name).findOne({})).rejects.toMatchObject(unauthorized);
      await expect(probes(() => forms, name).insert()).rejects.toMatchObject(unauthorized);
    }
  });
});

describe("the organisation guards", () => {
  it("can be touched by the request user, never created", async () => {
    const guards = requests.collection<{ _id: string }>(collections.orgGuards);
    await expect(
      guards.updateOne({ _id: "reportingLines" }, { $inc: { version: 1 } }),
    ).resolves.toMatchObject({ matchedCount: 1 });
    await expect(
      guards.insertOne({ _id: "extra", version: 1, updatedAt: day } as never),
    ).rejects.toMatchObject(unauthorized);
    await expect(
      guards.updateOne({ _id: "extra" }, { $set: { version: 1 } }, { upsert: true }),
    ).rejects.toMatchObject(unauthorized);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
