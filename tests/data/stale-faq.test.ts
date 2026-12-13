import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as reads from "@/lib/data/access/faqs";
import { getPolicyVersion } from "@/lib/data/access/policies";
import { collections } from "@/lib/data/internal/collections";
import type { Db } from "@/lib/data/internal/connection";
import {
  createContentService,
  type ContentService,
  type FaqInput,
} from "@/lib/data/internal/privileged/content-service";
import { actingUser } from "@/lib/data/internal/privileged/people-service";

import {
  addMember,
  addOrg,
  capsFor,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./access/fixtures";
import type { TestDatabase } from "./support";

// The reads and the services are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * The stale-FAQ guard. Publishing a policy marks needs_review, in the same transaction, every
 * unmerged FAQ linked to a section the publish changed or removed; the impact preview lists
 * exactly those FAQs beforehand; confirming or editing an FAQ ends the mark with a new version.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
let service: ContentService;
let writer: ReturnType<typeof actingUser>;
let hrCaps: Awaited<ReturnType<typeof capsFor>>;
let employeeCaps: Awaited<ReturnType<typeof capsFor>>;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const contentAdmin = await db.as("contentAdmin");
  service = createContentService({ client: contentAdmin.client, database: db.name });
  org = await addOrg(root);
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  writer = actingUser({ userId: hr.authUserId });
  hrCaps = await capsFor(sessionFor(hr.authUserId));
  const employee = await addMember(root, org, {});
  employeeCaps = await capsFor(sessionFor(employee.authUserId));
});

afterAll(async () => {
  await db?.drop();
});

let sequence = 0;
const requestId = () => `req-stale-${++sequence}`;
const oid = (id: string) => {
  const ObjectIdClass = (org.newId() as object).constructor as new (hex: string) => unknown;
  return new ObjectIdClass(id) as never;
};

const faqOf = (id: string) => root.collection(collections.faqs).findOne({ _id: oid(id) });
const versionsOf = (id: string) =>
  root
    .collection(collections.faqVersions)
    .find({ faqId: oid(id) }, { sort: { number: 1 } })
    .toArray();
const auditOf = (id: string) =>
  root
    .collection(collections.auditEvents)
    .find({ "target.id": oid(id) }, { sort: { _id: 1 } })
    .toArray();
const eventsOf = (id: string) =>
  root
    .collection(collections.contentEvents)
    .find({ sourceId: oid(id) }, { sort: { _id: 1 } })
    .toArray();

type Policy = { policyId: string; ids: Record<string, string>; version: number };

/** A policy published with three sections, A, B and C. */
async function publishedPolicy(): Promise<Policy> {
  const { policyId } = await service.createPolicy(writer, {
    slug: `stale-policy-${++sequence}`,
    title: "Leave",
  });
  const { sectionIds } = await service.saveDraft(writer, policyId, 1, {
    title: "Leave",
    sections: [
      { heading: "A", body: "Text A." },
      { heading: "B", body: "Text B." },
      { heading: "C", body: "Text C." },
    ],
  });
  await service.publish(writer, policyId, 2, "First issue");
  return { policyId, ids: { A: sectionIds[0]!, B: sectionIds[1]!, C: sectionIds[2]! }, version: 3 };
}

/** Saves the policy's next draft from its sections, changed as given; returns the new version. */
async function redraft(
  policy: Policy,
  sections: { key: string; heading?: string; body?: string }[],
): Promise<number> {
  const { version } = await service.saveDraft(writer, policy.policyId, policy.version, {
    title: "Leave",
    sections: sections.map(({ key, heading, body }) => ({
      sectionId: policy.ids[key],
      heading: heading ?? key,
      body: body ?? `Text ${key}.`,
    })),
  });
  policy.version = version;
  return version;
}

async function publish(policy: Policy, note = "Next issue") {
  const done = await service.publish(writer, policy.policyId, policy.version, note);
  policy.version = done.version;
  return done;
}

const input = (links: { policyId: string; sectionId: string }[]): FaqInput => ({
  question: `Stale question ${++sequence}?`,
  answer: "An answer.",
  audiences: ["all"],
  phrasings: [],
  linkedSections: links,
});

async function faqLinking(policy: Policy, ...keys: string[]) {
  const { faqId } = await service.createFaq(
    writer,
    input(keys.map((key) => ({ policyId: policy.policyId, sectionId: policy.ids[key]! }))),
    { requestId: requestId() },
  );
  return faqId;
}

describe("publishing a policy", () => {
  it("flags exactly the FAQs linked to a changed section, and none for untouched ones", async () => {
    const policy = await publishedPolicy();
    const onA = await faqLinking(policy, "A");
    const onB = await faqLinking(policy, "B");
    const onAandC = await faqLinking(policy, "A", "C");
    const unlinked = await service.createFaq(writer, input([]), { requestId: requestId() });

    await redraft(policy, [{ key: "A", body: "New text A." }, { key: "B" }, { key: "C" }]);
    const preview = await reads.listFaqsFlaggedByPublish(hrCaps, policy.policyId);
    const done = await publish(policy);

    expect(done.flaggedFaqIds.sort()).toEqual([onA, onAandC].sort());
    expect(preview.map((faq) => faq.id).sort()).toEqual(done.flaggedFaqIds.sort());
    expect(preview.find((faq) => faq.id === onAandC)?.staleSections).toEqual([
      { policyId: policy.policyId, sectionId: policy.ids.A },
    ]);
    for (const id of [onB, unlinked.faqId]) expect((await faqOf(id))?.status).toBe("active");
    const flagged = await faqOf(onA);
    expect(flagged).toMatchObject({ status: "needs_review", version: 2 });
    expect(flagged?.review.staleSections).toEqual([
      { policyId: oid(policy.policyId), sectionId: policy.ids.A },
    ]);
    expect(String(flagged?.review.policyVersionId)).toBe(done.versionId);
    // The content did not change, so the history did not either.
    expect(await versionsOf(onA)).toHaveLength(1);
  });

  it("flags an FAQ linked to a section the publish removed, or whose heading changed", async () => {
    const policy = await publishedPolicy();
    const onB = await faqLinking(policy, "B");
    const onC = await faqLinking(policy, "C");
    await redraft(policy, [{ key: "A" }, { key: "B", heading: "B renamed" }]);
    const done = await publish(policy);
    expect(done.flaggedFaqIds.sort()).toEqual([onB, onC].sort());
  });

  it("flags nothing on a first publish, or when the draft changes no linked section", async () => {
    const policy = await publishedPolicy();
    const onA = await faqLinking(policy, "A");
    await redraft(policy, [{ key: "A" }, { key: "B" }, { key: "C" }]);
    expect(await reads.listFaqsFlaggedByPublish(hrCaps, policy.policyId)).toEqual([]);
    expect((await publish(policy)).flaggedFaqIds).toEqual([]);
    expect((await faqOf(onA))?.status).toBe("active");
  });

  it("never flags a merged FAQ, and adds to the stale links of one already flagged", async () => {
    const policy = await publishedPolicy();
    const merged = await faqLinking(policy, "A");
    const twice = await faqLinking(policy, "A", "B");
    const target = await faqLinking(policy, "C");
    await root
      .collection(collections.faqs)
      .updateOne({ _id: oid(merged) }, { $set: { status: "merged", mergedInto: oid(target) } });

    await redraft(policy, [{ key: "A", body: "Changed." }, { key: "B" }, { key: "C" }]);
    expect((await publish(policy)).flaggedFaqIds).toEqual([twice]);
    await redraft(policy, [
      { key: "A", body: "Changed." },
      { key: "B", body: "Changed." },
      { key: "C" },
    ]);
    expect((await publish(policy)).flaggedFaqIds).toEqual([twice]);

    expect((await faqOf(merged))?.status).toBe("merged");
    const flagged = await faqOf(twice);
    expect(flagged).toMatchObject({ status: "needs_review", version: 3 });
    expect(
      flagged?.review.staleSections.map((link: { sectionId: string }) => link.sectionId),
    ).toEqual([policy.ids.A, policy.ids.B]);
  });

  it("records each flag in the audit log and the outbox, and names them in the publish", async () => {
    const policy = await publishedPolicy();
    const onA = await faqLinking(policy, "A");
    await redraft(policy, [{ key: "B" }, { key: "C" }]);
    const done = await publish(policy);

    const audit = await auditOf(onA);
    expect(audit.at(-1)).toMatchObject({
      action: "faq.flag_stale",
      actor: expect.objectContaining({ kind: "person", authUserId: writer.authUserId }),
      before: { version: 1, status: "active" },
      after: { version: 2, status: "needs_review", staleSections: [policy.ids.A] },
    });
    expect((await eventsOf(onA)).at(-1)).toMatchObject({ kind: "faq.flagged" });
    const publishAudit = (await auditOf(policy.policyId)).at(-1);
    expect(publishAudit).toMatchObject({ action: "policy.publish" });
    expect(publishAudit?.after.flaggedFaqs.map(String)).toEqual([onA]);
    expect(done.flaggedFaqIds).toEqual([onA]);
  });

  it("is all or nothing: when flagging fails, nothing is published and nothing is flagged", async () => {
    const policy = await publishedPolicy();
    const first = await faqLinking(policy, "A");
    const broken = await faqLinking(policy, "A");
    // A document the validator would refuse on any write, written past it as only root can.
    await root
      .collection(collections.faqs)
      .updateOne(
        { _id: oid(broken) },
        { $set: { legacy: true } },
        { bypassDocumentValidation: true },
      );
    await redraft(policy, [{ key: "A", body: "Changed." }, { key: "B" }, { key: "C" }]);
    const before = await root
      .collection(collections.policies)
      .findOne({ _id: oid(policy.policyId) });

    await expect(
      service.publish(writer, policy.policyId, policy.version, "Fails"),
    ).rejects.toThrow();

    const after = await root
      .collection(collections.policies)
      .findOne({ _id: oid(policy.policyId) });
    expect(after).toEqual(before);
    expect(
      await root
        .collection(collections.policyVersions)
        .countDocuments({ policyId: oid(policy.policyId) }),
    ).toBe(1);
    expect((await faqOf(first))?.status).toBe("active");
    expect((await faqOf(first))?.version).toBe(1);
  });

  it("makes a form opened before the publish meet a conflict", async () => {
    const policy = await publishedPolicy();
    const onA = await faqLinking(policy, "A");
    await redraft(policy, [{ key: "B" }, { key: "C" }]);
    await publish(policy);
    await expect(
      service.editFaq(writer, onA, 1, input([]), { reason: "Late", requestId: requestId() }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("publishing when the published version it replaces cannot be read", () => {
  it("flags every FAQ linking the policy, in the preview and the publish alike", async () => {
    const policy = await publishedPolicy();
    const other = await publishedPolicy();
    const onA = await faqLinking(policy, "A");
    const onC = await faqLinking(policy, "C");
    const elsewhere = await faqLinking(other, "A");
    // The draft changes nothing, but without the earlier text there is no telling what changed.
    await redraft(policy, [{ key: "A" }, { key: "B" }, { key: "C" }]);
    const current = await root
      .collection(collections.policies)
      .findOne({ _id: oid(policy.policyId) });
    await root
      .collection(collections.policyVersions)
      .deleteOne({ _id: current?.published.versionId });
    const preview = await reads.listFaqsFlaggedByPublish(hrCaps, policy.policyId);
    const done = await publish(policy);

    expect(done.flaggedFaqIds.sort()).toEqual([onA, onC].sort());
    expect(preview.map((faq) => faq.id).sort()).toEqual(done.flaggedFaqIds.sort());
    expect((await faqOf(onC))?.review.staleSections).toEqual([
      { policyId: oid(policy.policyId), sectionId: policy.ids.C },
    ]);
    expect((await faqOf(elsewhere))?.status).toBe("active");
  });
});

describe("the request id of a publish", () => {
  it("is the action's, on the publish and on every flag it makes", async () => {
    const policy = await publishedPolicy();
    const onA = await faqLinking(policy, "A");
    await redraft(policy, [{ key: "A", body: "New text A." }, { key: "B" }, { key: "C" }]);
    const id = requestId();
    const done = await service.publish(writer, policy.policyId, policy.version, "Next", {
      requestId: id,
    });
    policy.version = done.version;
    const published = await root
      .collection(collections.auditEvents)
      .findOne(
        { action: "policy.publish", "target.id": oid(policy.policyId) },
        { sort: { _id: -1 } },
      );
    expect(published?.requestId).toBe(id);
    const flag = (await auditOf(onA)).find((event) => event.action === "faq.flag_stale");
    expect(flag?.requestId).toBe(id);
  });

  it("is refused when malformed, before anything is written", async () => {
    const policy = await publishedPolicy();
    await expect(
      service.discardDraft(writer, policy.policyId, policy.version, { requestId: "" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("an FAQ change made while a publish runs", () => {
  /**
   * Starts a transaction that links section B to an existing FAQ, as an FAQ edit does, and leaves
   * it open. With `guard`, it also writes the policy's link guard, as the content service does.
   */
  async function openLinkingChange(policy: Policy, faqId: string, guard: boolean) {
    const contentAdmin = await db.as("contentAdmin");
    const session = contentAdmin.client.startSession();
    session.startTransaction({
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
    });
    const database = contentAdmin.client.db(db.name);
    await database.collection(collections.faqs).updateOne(
      { _id: oid(faqId) },
      {
        $push: { linkedSections: { policyId: oid(policy.policyId), sectionId: policy.ids.B } },
      } as never,
      { session },
    );
    if (guard) {
      await database
        .collection(collections.policies)
        .updateOne({ _id: oid(policy.policyId) }, { $inc: { linkGuard: 1 } }, { session });
    }
    return session;
  }

  it("holds the publish until the change commits, then flags the FAQ it now links", async () => {
    const policy = await publishedPolicy();
    const faqId = await faqLinking(policy, "C");
    await redraft(policy, [{ key: "A" }, { key: "B", body: "New text B." }, { key: "C" }]);
    const session = await openLinkingChange(policy, faqId, true);

    let settled = false;
    const publishing = publish(policy).finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(settled).toBe(false);
    await session.commitTransaction();
    await session.endSession();

    expect((await publishing).flaggedFaqIds).toEqual([faqId]);
    expect((await faqOf(faqId))?.review.staleSections).toEqual([
      { policyId: oid(policy.policyId), sectionId: policy.ids.B },
    ]);
  });

  it("without the guard, the publish misses the FAQ: the gap the guard closes", async () => {
    const policy = await publishedPolicy();
    const faqId = await faqLinking(policy, "C");
    await redraft(policy, [{ key: "A" }, { key: "B", body: "New text B." }, { key: "C" }]);
    const session = await openLinkingChange(policy, faqId, false);

    const done = await publish(policy);
    await session.commitTransaction();
    await session.endSession();

    expect(done.flaggedFaqIds).toEqual([]);
    expect((await faqOf(faqId))?.status).toBe("active");
  });

  it("is written by every FAQ change that links a section", async () => {
    const policy = await publishedPolicy();
    const guardOf = async () =>
      (await root.collection(collections.policies).findOne({ _id: oid(policy.policyId) }))
        ?.linkGuard ?? 0;
    const before = await guardOf();
    const faqId = await faqLinking(policy, "A");
    expect(await guardOf()).toBe(before + 1);
    await service.editFaq(
      writer,
      faqId,
      1,
      input([{ policyId: policy.policyId, sectionId: policy.ids.B }]),
      {
        reason: "Points at B.",
        requestId: requestId(),
      },
    );
    expect(await guardOf()).toBe(before + 2);
    // A change with no links leaves the guard alone; it cannot make a publish miss anything.
    await service.createFaq(writer, input([]), { requestId: requestId() });
    expect(await guardOf()).toBe(before + 2);
  });
});

describe("reviewing a flagged FAQ", () => {
  async function flagged() {
    const policy = await publishedPolicy();
    const faqId = await faqLinking(policy, "A");
    await redraft(policy, [{ key: "A", body: "Changed." }, { key: "B" }, { key: "C" }]);
    const done = await publish(policy);
    return { policy, faqId, number: done.number };
  }

  it("confirming makes it active again with a new version of the same content", async () => {
    const { faqId, number } = await flagged();
    const id = requestId();
    const done = await service.confirmFaq(writer, faqId, 2, { requestId: id });
    expect(done).toEqual({ version: 3, number: 2 });

    const faq = await faqOf(faqId);
    expect(faq).toMatchObject({ status: "active", version: 3, current: { number: 2 } });
    expect(faq).not.toHaveProperty("review");
    const [first, second] = await versionsOf(faqId);
    expect(second).toMatchObject({
      kind: "edit",
      reason: `Reviewed against version ${number} of the policy`,
      changedBy: writer.authUserId,
    });
    expect(second?.snapshot).toEqual(first?.snapshot);
    expect((await auditOf(faqId)).at(-1)).toMatchObject({
      action: "faq.confirm_review",
      requestId: id,
      after: { version: 3, number: 2, status: "active" },
    });
    expect((await eventsOf(faqId)).at(-1)).toMatchObject({ kind: "faq.reviewed" });
  });

  it("editing ends the mark too, with the edit as the review", async () => {
    const { policy, faqId } = await flagged();
    await service.editFaq(
      writer,
      faqId,
      2,
      input([{ policyId: policy.policyId, sectionId: policy.ids.A! }]),
      { reason: "Matches the new text", requestId: requestId() },
    );
    const faq = await faqOf(faqId);
    expect(faq).toMatchObject({ status: "active", version: 3 });
    expect(faq).not.toHaveProperty("review");
    expect((await auditOf(faqId)).at(-1)).toMatchObject({
      action: "faq.edit",
      before: { status: "needs_review" },
      after: { status: "active" },
    });
  });

  it("restoring an earlier version keeps the mark: restoring is not a review", async () => {
    const { faqId } = await flagged();
    const before = (await faqOf(faqId))!.review;
    await service.restoreFaq(writer, faqId, 2, 1, {
      reason: "Back to the first",
      requestId: requestId(),
    });
    expect(await faqOf(faqId)).toMatchObject({
      status: "needs_review",
      version: 3,
      review: before,
    });
  });

  it("refuses to confirm an FAQ that does not need review, or at a stale version", async () => {
    const { faqId } = await flagged();
    await expect(
      service.confirmFaq(writer, faqId, 1, { requestId: requestId() }),
    ).rejects.toMatchObject({ code: "conflict" });
    await service.confirmFaq(writer, faqId, 2, { requestId: requestId() });
    await expect(
      service.confirmFaq(writer, faqId, 3, { requestId: requestId() }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(service.confirmFaq(writer, faqId, 3, {} as never)).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("shows HR the stale links while the mark lasts", async () => {
    const { policy, faqId } = await flagged();
    expect((await reads.getFaqForEdit(hrCaps, faqId))?.review).toEqual({
      staleSections: [{ policyId: policy.policyId, sectionId: policy.ids.A }],
      flaggedAt: expect.any(Date),
    });
    await service.confirmFaq(writer, faqId, 2, { requestId: requestId() });
    expect((await reads.getFaqForEdit(hrCaps, faqId))?.review).toBeNull();
  });
});

describe("the impact preview and past versions", () => {
  it("are for HR alone", async () => {
    const policy = await publishedPolicy();
    await expect(reads.listFaqsFlaggedByPublish(employeeCaps, policy.policyId)).rejects.toThrow(
      /Only HR/,
    );
    await expect(getPolicyVersion(employeeCaps, policy.policyId, 1)).rejects.toThrow(/Only HR/);
  });

  it("the preview lists nothing for a policy without a draft or never published", async () => {
    const policy = await publishedPolicy();
    await faqLinking(policy, "A");
    expect(await reads.listFaqsFlaggedByPublish(hrCaps, policy.policyId)).toEqual([]);
    const { policyId } = await service.createPolicy(writer, {
      slug: `never-published-${++sequence}`,
      title: "Draft only",
    });
    expect(await reads.listFaqsFlaggedByPublish(hrCaps, policyId)).toEqual([]);
    expect(await reads.listFaqsFlaggedByPublish(hrCaps, "nonsense")).toEqual([]);
  });

  it("reads one past version by number, unchanged by later publishes", async () => {
    const policy = await publishedPolicy();
    await redraft(policy, [{ key: "A", body: "Changed." }]);
    await publish(policy, "Second issue");

    const first = await getPolicyVersion(hrCaps, policy.policyId, 1);
    expect(first).toMatchObject({
      number: 1,
      title: "Leave",
      changeNote: "First issue",
      publishedBy: writer.authUserId,
      publishedAt: expect.any(Date),
    });
    expect(first?.sections.map((section) => section.body)).toEqual([
      "Text A.",
      "Text B.",
      "Text C.",
    ]);
    expect((await getPolicyVersion(hrCaps, policy.policyId, 2))?.sections).toHaveLength(1);
    expect(await getPolicyVersion(hrCaps, policy.policyId, 3)).toBeNull();
    expect(await getPolicyVersion(hrCaps, policy.policyId, 0)).toBeNull();
    expect(await getPolicyVersion(hrCaps, "nonsense", 1)).toBeNull();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
