import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { getDatabase } from "@/lib/data/internal/client";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  contentAdminUser,
  createContentService,
  type ContentService,
} from "@/lib/data/internal/privileged/content-service";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import { userNames } from "@/lib/data/internal/setup";

import * as reads from "@/lib/data/access/policies";

import {
  addMember as addAppMember,
  addOrg,
  capsFor,
  sessionFor,
  useAppDatabase,
} from "./access/fixtures";
import { insertMembership, unauthorized, validationFailed, type TestDatabase } from "./support";

// The people service and the reads are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

let db: TestDatabase;
let root: Db;
let contentAdmin: Db;
let app: Db;
let service: ContentService;
let ObjectIdClass: new (id?: string) => unknown;
const objectId = (id?: string) => new ObjectIdClass(id) as never;

beforeAll(async () => {
  // The app user's connection string goes into the environment, so the reads run as the app does.
  ({ db, root } = await useAppDatabase(import.meta.url));
  contentAdmin = await db.as("contentAdmin");
  app = getDatabase();
  const { insertedId } = await root.collection("idSource").insertOne({});
  ObjectIdClass = insertedId.constructor as new (id?: string) => unknown;
  service = createContentService({ client: contentAdmin.client, database: db.name });
});

afterAll(async () => {
  await db?.drop();
});

let sequence = 0;
const next = () => (++sequence).toString().padStart(4, "0");
const uuid = () => `00000000-0000-4000-9000-${next().padStart(12, "0")}`;
const tracked = () => ({ createdAt: new Date(), updatedAt: new Date(), version: 1 });

async function addMember(membership: Document = {}, person: Document = {}) {
  const n = next();
  const personId = objectId();
  await root.collection(collections.people).insertOne({
    _id: personId,
    employeeNumber: `W-${n}`,
    name: { given: "Rowan", family: `Ellis ${n}` },
    workEmail: `writer.${n}@example.com`,
    departmentId: objectId(),
    locationId: objectId(),
    jobTitle: "HR partner",
    startDate: new Date("2026-01-05"),
    employmentStatus: "active",
    managerId: null,
    ...tracked(),
    ...person,
  });
  const userId = uuid();
  await insertMembership(root, {
    _id: userId,
    personId,
    role: "hr",
    status: "active",
    ...tracked(),
    ...membership,
  });
  return actingUser({ userId });
}

const slug = () => `leave-policy-${next()}`;
const policyOf = (id: string) =>
  root.collection(collections.policies).findOne({ _id: objectId(id) });
const versionsOf = (id: string) =>
  root
    .collection(collections.policyVersions)
    .find({ policyId: objectId(id) }, { sort: { number: 1 } })
    .toArray();
const eventsOf = (id: string) =>
  root
    .collection(collections.contentEvents)
    .find({ sourceId: objectId(id) }, { sort: { _id: 1 } })
    .toArray();
const auditOf = (id: string) =>
  root
    .collection(collections.auditEvents)
    .find({ "target.id": objectId(id) }, { sort: { _id: 1 } })
    .toArray();

const sections = [
  { heading: "Who this covers", body: "Every employee on a permanent contract." },
  { heading: "How to request leave", body: "Ask your manager at least two weeks ahead." },
];

describe("the content admin user", () => {
  it("is the user the service checks for", () => {
    expect(contentAdminUser).toBe(userNames.contentAdmin);
  });

  it("is refused by the service when the client is another user's", () => {
    expect(() => createContentService({ client: app.client, database: db.name })).toThrow(
      /content admin user/,
    );
  });

  it("cannot change or remove a published version, nor remove a policy", async () => {
    const versions = contentAdmin.collection(collections.policyVersions);
    await expect(versions.updateOne({}, { $set: { title: "Changed" } })).rejects.toMatchObject(
      unauthorized,
    );
    await expect(versions.deleteOne({})).rejects.toMatchObject(unauthorized);
    await expect(contentAdmin.collection(collections.policies).deleteOne({})).rejects.toMatchObject(
      unauthorized,
    );
    await expect(
      contentAdmin.collection(collections.people).updateOne({}, { $set: { jobTitle: "x" } }),
    ).rejects.toMatchObject(unauthorized);
    await expect(
      contentAdmin.collection(collections.contentEvents).find({}).toArray(),
    ).rejects.toMatchObject(unauthorized);
  });

  it("leaves the application user able to read policies but not write them", async () => {
    await expect(app.collection(collections.policies).find({}).toArray()).resolves.toBeDefined();
    await expect(
      app.collection(collections.policies).insertOne({ slug: "no" }),
    ).rejects.toMatchObject(unauthorized);
    await expect(
      app.collection(collections.contentEvents).find({}).toArray(),
    ).rejects.toMatchObject(unauthorized);
  });
});

describe("creating, drafting and publishing a policy", () => {
  it("creates a policy with an empty draft, audited and recorded in the outbox", async () => {
    const user = await addMember();
    const s = slug();
    const { policyId, version } = await service.createPolicy(user, {
      slug: s,
      title: " Annual leave ",
    });
    expect(version).toBe(1);
    const policy = await policyOf(policyId);
    expect(policy).toMatchObject({
      slug: s,
      title: "Annual leave",
      draft: { title: "Annual leave", sections: [], updatedBy: user.authUserId },
      createdBy: user.authUserId,
      version: 1,
    });
    expect(policy?.published).toBeUndefined();
    expect((await eventsOf(policyId)).map((event) => event.kind)).toEqual(["policy.created"]);
    const [audit] = await auditOf(policyId);
    expect(audit).toMatchObject({
      action: "policy.create",
      target: { type: "policy" },
      actor: { kind: "person", authUserId: user.authUserId, role: "hr" },
      before: null,
      after: { slug: s, version: 1 },
    });
  });

  it("refuses a slug another policy has", async () => {
    const user = await addMember();
    const s = slug();
    await service.createPolicy(user, { slug: s, title: "First" });
    await expect(service.createPolicy(user, { slug: s, title: "Second" })).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringMatching(/slug/),
    });
  });

  it.each(["ab", "Leave", "leave--policy", "-leave", "leave_policy", "a".repeat(81)])(
    "refuses the slug %j",
    async (bad) => {
      const user = await addMember();
      await expect(service.createPolicy(user, { slug: bad, title: "T" })).rejects.toMatchObject({
        code: "invalid_input",
      });
    },
  );

  it("saves a draft, giving new sections ids and keeping the ids it is sent", async () => {
    const user = await addMember();
    const { policyId } = await service.createPolicy(user, { slug: slug(), title: "Leave" });
    const first = await service.saveDraft(user, policyId, 1, { title: "Leave", sections });
    expect(first.version).toBe(2);
    expect(first.sectionIds).toHaveLength(2);
    for (const id of first.sectionIds) expect(id).toMatch(/^[0-9a-f]{16}$/);

    const second = await service.saveDraft(user, policyId, 2, {
      title: "Leave",
      sections: [
        { sectionId: first.sectionIds[1], heading: "Requests", body: "Two weeks ahead." },
        { heading: "Carry-over", body: "Up to five days." },
      ],
    });
    expect(second.sectionIds[0]).toBe(first.sectionIds[1]);
    expect(second.sectionIds[1]).not.toBe(first.sectionIds[0]);
    const policy = await policyOf(policyId);
    expect(policy?.draft.sections.map((section: Document) => section.heading)).toEqual([
      "Requests",
      "Carry-over",
    ]);
    expect((await eventsOf(policyId)).map((event) => event.kind)).toEqual([
      "policy.created",
      "policy.draft_saved",
      "policy.draft_saved",
    ]);
  });

  it("refuses a section id that belongs to another policy", async () => {
    const user = await addMember();
    const one = await service.createPolicy(user, { slug: slug(), title: "One" });
    const two = await service.createPolicy(user, { slug: slug(), title: "Two" });
    const { sectionIds } = await service.saveDraft(user, one.policyId, 1, {
      title: "One",
      sections,
    });
    await expect(
      service.saveDraft(user, two.policyId, 1, {
        title: "Two",
        sections: [{ sectionId: sectionIds[0], heading: "Borrowed", body: "Text." }],
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect((await policyOf(two.policyId))?.version).toBe(1);
  });

  it.each([
    [
      "a repeated id",
      [
        { sectionId: "0123456789abcdef", heading: "a", body: "b" },
        { sectionId: "0123456789abcdef", heading: "c", body: "d" },
      ],
    ],
    ["an extra field", [{ heading: "a", body: "b", html: "<b>x</b>" }]],
    ["an empty heading", [{ heading: " ", body: "b" }]],
    ["a long body", [{ heading: "a", body: "x".repeat(20_001) }]],
    ["too many sections", Array.from({ length: 101 }, () => ({ heading: "a", body: "b" }))],
  ])("refuses a draft with %s", async (_, bad) => {
    const user = await addMember();
    const { policyId } = await service.createPolicy(user, { slug: slug(), title: "Leave" });
    await expect(
      service.saveDraft(user, policyId, 1, { title: "Leave", sections: bad as never }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses a stale version, and writes nothing", async () => {
    const user = await addMember();
    const { policyId } = await service.createPolicy(user, { slug: slug(), title: "Leave" });
    await service.saveDraft(user, policyId, 1, { title: "Leave", sections });
    await expect(
      service.saveDraft(user, policyId, 1, { title: "Old", sections }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(service.publish(user, policyId, 1, "First")).rejects.toMatchObject({
      code: "conflict",
    });
    expect((await policyOf(policyId))?.draft.title).toBe("Leave");
    expect(await eventsOf(policyId)).toHaveLength(2);
  });

  it("lets only one of two concurrent saves at the same version through", async () => {
    const user = await addMember();
    const { policyId } = await service.createPolicy(user, { slug: slug(), title: "Leave" });
    const results = await Promise.allSettled([
      service.saveDraft(user, policyId, 1, { title: "A", sections }),
      service.saveDraft(user, policyId, 1, { title: "B", sections }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    expect((await policyOf(policyId))?.version).toBe(2);
  });

  it("lets only one of two concurrent publishes through, with exactly one snapshot", async () => {
    const user = await addMember();
    const { policyId } = await service.createPolicy(user, { slug: slug(), title: "Leave" });
    await service.saveDraft(user, policyId, 1, { title: "Leave", sections });
    const results = await Promise.allSettled([
      service.publish(user, policyId, 2, "First"),
      service.publish(user, policyId, 2, "Also first"),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    const versions = await versionsOf(policyId);
    expect(versions).toHaveLength(1);
    expect((await policyOf(policyId))?.published.versionId).toEqual(versions[0]._id);
    const kinds = (await eventsOf(policyId)).map((event) => event.kind);
    expect(kinds.filter((kind) => kind === "policy.published")).toHaveLength(1);
  });

  it("publishes the draft as a snapshot, and keeps every earlier one", async () => {
    const user = await addMember();
    const { policyId } = await service.createPolicy(user, { slug: slug(), title: "Leave" });
    await service.saveDraft(user, policyId, 1, { title: "Annual leave", sections });
    const first = await service.publish(user, policyId, 2, " First issue ");
    expect(first).toMatchObject({ version: 3, number: 1 });

    let policy = await policyOf(policyId);
    expect(policy?.draft).toBeUndefined();
    expect(policy?.title).toBe("Annual leave");
    expect(policy?.published).toMatchObject({ number: 1, versionId: objectId(first.versionId) });

    await service.saveDraft(user, policyId, 3, {
      title: "Annual leave",
      sections: [{ heading: "Who this covers", body: "Everyone." }],
    });
    const second = await service.publish(user, policyId, 4, "Covers everyone");
    expect(second.number).toBe(2);
    policy = await policyOf(policyId);
    expect(policy?.published.versionId).toEqual(objectId(second.versionId));

    const versions = await versionsOf(policyId);
    expect(versions.map((version) => [version.number, version.changeNote])).toEqual([
      [1, "First issue"],
      [2, "Covers everyone"],
    ]);
    expect(versions[0].sections.map((section: Document) => section.body)).toEqual(
      sections.map((section) => section.body),
    );
    expect(versions[1]).toMatchObject({ publishedBy: user.authUserId });

    const events = await eventsOf(policyId);
    expect(events.filter((event) => event.kind === "policy.published")).toEqual([
      expect.objectContaining({ versionId: objectId(first.versionId) }),
      expect.objectContaining({ versionId: objectId(second.versionId) }),
    ]);
    const audit = (await auditOf(policyId)).filter((event) => event.action === "policy.publish");
    expect(audit[1]).toMatchObject({
      before: { version: 4, number: 1, versionId: objectId(first.versionId) },
      after: { version: 5, number: 2, versionId: objectId(second.versionId) },
    });
  });

  it("refuses to publish without a draft, with no sections, or without a change note", async () => {
    const user = await addMember();
    const { policyId } = await service.createPolicy(user, { slug: slug(), title: "Leave" });
    await expect(service.publish(user, policyId, 1, "Empty")).rejects.toMatchObject({
      code: "invalid_input",
    });
    await service.saveDraft(user, policyId, 1, { title: "Leave", sections });
    await expect(service.publish(user, policyId, 2, "  ")).rejects.toMatchObject({
      code: "invalid_input",
    });
    await service.publish(user, policyId, 2, "First");
    await expect(service.publish(user, policyId, 3, "Again")).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(await versionsOf(policyId)).toHaveLength(1);
  });

  it("discards a draft and leaves the published version as it was", async () => {
    const user = await addMember();
    const { policyId } = await service.createPolicy(user, { slug: slug(), title: "Leave" });
    await service.saveDraft(user, policyId, 1, { title: "Leave", sections });
    const { versionId } = await service.publish(user, policyId, 2, "First");
    await service.saveDraft(user, policyId, 3, { title: "Rewrite", sections });
    expect(await service.discardDraft(user, policyId, 4)).toEqual({ version: 5 });
    const policy = await policyOf(policyId);
    expect(policy?.draft).toBeUndefined();
    expect(policy?.title).toBe("Leave");
    expect(policy?.published.versionId).toEqual(objectId(versionId));
    await expect(service.discardDraft(user, policyId, 5)).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("names an unknown or malformed policy as not found", async () => {
    const user = await addMember();
    await expect(
      service.saveDraft(user, "0123456789abcdef01234567", 1, { title: "T", sections }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(service.discardDraft(user, "not-an-id", 1)).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("who may change policies", () => {
  it("allows any active HR member, without people.manage", async () => {
    const user = await addMember({ permissions: [] });
    await expect(
      service.createPolicy(user, { slug: slug(), title: "Leave" }),
    ).resolves.toMatchObject({ version: 1 });
  });

  it.each([
    ["an employee", { role: "employee" }, {}],
    ["a manager", { role: "manager" }, {}],
    ["a disabled HR member", { status: "disabled" }, {}],
    ["an HR member whose person has left", {}, { employmentStatus: "terminated" }],
  ])("refuses %s, and writes nothing", async (_, membership, person) => {
    const user = await addMember(membership, person);
    const s = slug();
    await expect(service.createPolicy(user, { slug: s, title: "Leave" })).rejects.toMatchObject({
      code: "not_authorized",
    });
    expect(await root.collection(collections.policies).findOne({ slug: s })).toBeNull();
  });

  it("refuses an account with no membership", async () => {
    await expect(
      service.createPolicy(actingUser({ userId: uuid() }), { slug: slug(), title: "Leave" }),
    ).rejects.toMatchObject({ code: "not_authorized" });
  });
});

describe("the policy validators", () => {
  it("refuse a published version without its publisher or change note", async () => {
    await expect(
      root.collection(collections.policyVersions).insertOne({
        policyId: objectId(),
        number: 1,
        title: "Leave",
        sections: [{ sectionId: "0123456789abcdef", heading: "a", body: "b" }],
        publishedAt: new Date(),
      }),
    ).rejects.toMatchObject(validationFailed);
  });

  it("refuse a second version with the same number", async () => {
    const policyId = objectId();
    const version = {
      policyId,
      number: 1,
      title: "Leave",
      sections: [{ sectionId: "0123456789abcdef", heading: "a", body: "b" }],
      changeNote: "First",
      publishedBy: uuid(),
      publishedAt: new Date(),
    };
    await root.collection(collections.policyVersions).insertOne({ ...version });
    await expect(
      root.collection(collections.policyVersions).insertOne({ ...version }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it("refuse an outbox record of an unknown kind", async () => {
    await expect(
      root
        .collection(collections.contentEvents)
        .insertOne({ kind: "policy.deleted", sourceId: objectId(), at: new Date() }),
    ).rejects.toMatchObject(validationFailed);
  });
});

describe("reading policies", () => {
  let hrCaps: Awaited<ReturnType<typeof capsFor>>;
  let employeeCaps: Awaited<ReturnType<typeof capsFor>>;
  let publishedId: string;
  let draftOnlyId: string;
  let publishedSlug: string;
  let draftOnlySlug: string;
  let sectionIds: string[];

  beforeAll(async () => {
    const org = await addOrg(root);
    const hr = await addAppMember(root, org, { role: "hr", permissions: [] });
    const employee = await addAppMember(root, org);
    hrCaps = await capsFor(sessionFor(hr.authUserId));
    employeeCaps = await capsFor(sessionFor(employee.authUserId));

    const writer = actingUser({ userId: hr.authUserId });
    publishedSlug = slug();
    draftOnlySlug = slug();
    ({ policyId: publishedId } = await service.createPolicy(writer, {
      slug: publishedSlug,
      title: "Annual leave",
    }));
    ({ sectionIds } = await service.saveDraft(writer, publishedId, 1, {
      title: "Annual leave",
      sections,
    }));
    await service.publish(writer, publishedId, 2, "First issue");
    await service.saveDraft(writer, publishedId, 3, {
      title: "Annual leave (draft)",
      sections: [{ heading: "Unpublished", body: "Draft text no employee may read." }],
    });
    ({ policyId: draftOnlyId } = await service.createPolicy(writer, {
      slug: draftOnlySlug,
      title: "Remote work",
    }));
  });

  it("show every member the published version only, never a draft", async () => {
    const listed = await reads.listPublishedPolicies(employeeCaps);
    const mine = listed.filter((policy) => [publishedId, draftOnlyId].includes(policy.id));
    expect(mine).toEqual([
      {
        id: publishedId,
        slug: publishedSlug,
        title: "Annual leave",
        number: 1,
        publishedAt: expect.any(Date),
      },
    ]);
    const policy = await reads.getPublishedPolicy(employeeCaps, publishedSlug);
    expect(policy).toMatchObject({ title: "Annual leave", number: 1, changeNote: "First issue" });
    expect(policy?.sections).toEqual(
      sections.map((section, index) => ({ sectionId: sectionIds[index], ...section })),
    );
    expect(JSON.stringify(policy)).not.toContain("Draft text");
    expect(await reads.getPublishedPolicy(employeeCaps, draftOnlySlug)).toBeNull();
    expect(await reads.getPublishedPolicy(employeeCaps, "Not A Slug")).toBeNull();
  });

  it("pass over a policy whose published pointer is null, as if it had none", async () => {
    // The validator refuses a null pointer; one written past it must still not break the reads.
    const nullSlug = slug();
    const nullId = objectId();
    await root
      .collection(collections.policies)
      .insertOne(
        { _id: nullId, slug: nullSlug, title: "Null pointer", published: null, ...tracked() },
        { bypassDocumentValidation: true },
      );
    const listed = await reads.listPublishedPolicies(employeeCaps);
    expect(listed.map((policy) => policy.id)).not.toContain(String(nullId));
    expect(listed.map((policy) => policy.id)).toContain(publishedId);
    expect(await reads.getPublishedPolicy(employeeCaps, nullSlug)).toBeNull();
    expect(await reads.getPublishedPolicyById(employeeCaps, String(nullId))).toBeNull();
    expect((await reads.getPublishedPolicyById(employeeCaps, publishedId))?.number).toBe(1);
  });

  it("show HR every policy with its draft and history", async () => {
    const listed = await reads.listPolicies(hrCaps);
    expect(listed.find((policy) => policy.id === publishedId)).toMatchObject({
      hasDraft: true,
      publishedNumber: 1,
      version: 4,
    });
    expect(listed.find((policy) => policy.id === draftOnlyId)).toMatchObject({
      hasDraft: true,
      publishedNumber: null,
    });
    const edit = await reads.getPolicyForEdit(hrCaps, publishedId);
    expect(edit?.draft?.title).toBe("Annual leave (draft)");
    expect(edit?.published?.number).toBe(1);
    const history = await reads.listPolicyVersions(hrCaps, publishedId);
    expect(history.map((entry) => [entry.number, entry.changeNote])).toEqual([[1, "First issue"]]);
    expect(await reads.getPolicyForEdit(hrCaps, "not-an-id")).toBeNull();
  });

  it("refuse drafts and history to a member who is not HR", async () => {
    await expect(reads.listPolicies(employeeCaps)).rejects.toThrow(/Only HR/);
    await expect(reads.getPolicyForEdit(employeeCaps, publishedId)).rejects.toThrow(/Only HR/);
    await expect(reads.listPolicyVersions(employeeCaps, publishedId)).rejects.toThrow(/Only HR/);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
