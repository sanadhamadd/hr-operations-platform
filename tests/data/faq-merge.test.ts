import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as reads from "@/lib/data/access/faqs";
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
 * Merging and splitting FAQs. A merge moves the merged FAQ's question, phrasings and links to the
 * survivor and leaves it pointing there, with every earlier merge re-pointed, so redirects stay
 * one step; a split moves exactly the chosen phrasings to a new FAQ. Each is one transaction:
 * refused or conflicting, nothing is written.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
let service: ContentService;
let writer: ReturnType<typeof actingUser>;
let writerId: string;
let otherWriter: ReturnType<typeof actingUser>;
let employeeCaps: Awaited<ReturnType<typeof capsFor>>;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const contentAdmin = await db.as("contentAdmin");
  service = createContentService({ client: contentAdmin.client, database: db.name });
  org = await addOrg(root);
  const hr = await addMember(root, org, { role: "hr", permissions: [] });
  writerId = hr.authUserId;
  writer = actingUser({ userId: hr.authUserId });
  const hr2 = await addMember(root, org, { role: "hr", permissions: [] });
  otherWriter = actingUser({ userId: hr2.authUserId });
  const employee = await addMember(root, org, {});
  employeeCaps = await capsFor(sessionFor(employee.authUserId));
});

afterAll(async () => {
  await db?.drop();
});

let sequence = 0;
const requestId = () => `req-merge-${++sequence}`;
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

const input = (change: Partial<FaqInput> = {}): FaqInput => ({
  question: `Question ${++sequence}`,
  answer: "An answer.",
  audiences: ["all"],
  phrasings: [],
  linkedSections: [],
  ...change,
});

async function newFaq(change: Partial<FaqInput> = {}, by = writer) {
  const { faqId } = await service.createFaq(by, input(change), { requestId: requestId() });
  return faqId;
}

/** Everything a change may write, to show a refused one wrote nothing. */
async function stateOf(ids: string[]) {
  return Promise.all(
    ids.map(async (id) => ({
      faq: await faqOf(id),
      versions: (await versionsOf(id)).length,
      audit: (await auditOf(id)).length,
      events: (await eventsOf(id)).length,
    })),
  );
}

const merge = (from: string, into: string, versions: [number, number] = [1, 1], reason = "Same") =>
  service.mergeFaq(writer, from, versions[0], into, versions[1], {
    reason,
    requestId: requestId(),
  });

/** A policy published with two sections; returns its id and section ids. */
async function publishedPolicy() {
  const { policyId } = await service.createPolicy(writer, {
    slug: `merge-policy-${++sequence}`,
    title: "Leave",
  });
  const { sectionIds } = await service.saveDraft(writer, policyId, 1, {
    title: "Leave",
    sections: [
      { heading: "A", body: "Text A." },
      { heading: "B", body: "Text B." },
    ],
  });
  await service.publish(writer, policyId, 2, "First issue");
  return { policyId, sectionIds };
}

describe("merging an FAQ", () => {
  it("moves its question, phrasings and links to the survivor, without repeats", async () => {
    const { policyId, sectionIds } = await publishedPolicy();
    const into = await newFaq({
      question: "How do I book leave?",
      phrasings: ["Booking time off"],
      linkedSections: [{ policyId, sectionId: sectionIds[0]! }],
    });
    const from = await newFaq(
      {
        question: "Where do I request holiday?",
        phrasings: ["booking  TIME off", "Holiday request form"],
        linkedSections: [
          { policyId, sectionId: sectionIds[0]! },
          { policyId, sectionId: sectionIds[1]! },
        ],
      },
      otherWriter,
    );
    const id = requestId();
    const done = await service.mergeFaq(writer, from, 1, into, 1, {
      reason: "Same",
      requestId: id,
    });
    expect(done).toEqual({ survivorId: into, version: 2, number: 2, repointed: [] });

    const survivor = (await faqOf(into))!;
    expect(survivor.question).toBe("How do I book leave?");
    expect(survivor.status).toBe("active");
    expect(survivor.phrasings.map((p: { text: string }) => p.text)).toEqual([
      "Booking time off",
      "Where do I request holiday?",
      "Holiday request form",
    ]);
    // Moved phrasings keep who added them, not the merger.
    const moved = survivor.phrasings.find(
      (p: { text: string }) => p.text === "Holiday request form",
    );
    expect(moved.addedBy).not.toBe(writerId);
    expect(survivor.linkedSections.map((l: { sectionId: string }) => l.sectionId)).toEqual(
      sectionIds,
    );

    const loser = (await faqOf(from))!;
    expect(loser.status).toBe("merged");
    expect(String(loser.mergedInto)).toBe(into);
    expect(loser.version).toBe(2);

    // Both histories show the merge, by the actor, and both audits carry the request id.
    for (const [faq, words] of [
      [into, `Merged in FAQ ${from}: Same`],
      [from, `Merged into FAQ ${into}: Same`],
    ] as const) {
      const last = (await versionsOf(faq)).at(-1)!;
      expect(last).toMatchObject({ number: 2, kind: "merge", changedBy: writerId, reason: words });
      const audit = (await auditOf(faq)).at(-1)!;
      expect(audit).toMatchObject({ action: "faq.merge", requestId: id });
      expect(audit.actor.authUserId).toBe(writerId);
      expect((await eventsOf(faq)).at(-1)!.kind).toBe("faq.edited");
    }
    expect((await versionsOf(from)).at(-1)!.snapshot.question).toBe("Where do I request holiday?");
  });

  it("keeps redirects one step: after A into B and B into C, both lead to C", async () => {
    const [a, b, c] = [await newFaq(), await newFaq(), await newFaq()];
    await merge(a, b);
    const done = await merge(b, c, [2, 1]);
    expect(done.repointed).toEqual([a]);

    expect(String((await faqOf(a))!.mergedInto)).toBe(c);
    expect(String((await faqOf(b))!.mergedInto)).toBe(c);
    const repointAudit = (await auditOf(a)).at(-1)!;
    expect(repointAudit).toMatchObject({ action: "faq.repoint" });
    expect(repointAudit.after.mergedInto).toBe(c);
    for (const id of [a, b]) {
      expect(await reads.getFaq(employeeCaps, id)).toMatchObject({ id: c, redirectedFrom: id });
    }
  });

  it("ends a merged FAQ's review mark", async () => {
    const [from, into] = [await newFaq(), await newFaq()];
    await root.collection(collections.faqs).updateOne(
      { _id: oid(from) },
      {
        $set: {
          status: "needs_review",
          review: {
            staleSections: [{ policyId: org.newId(), sectionId: "1a2b3c4d5e6f7a8b" }],
            policyVersionId: org.newId(),
            flaggedAt: new Date(),
          },
        },
      },
    );
    await merge(from, into);
    const loser = (await faqOf(from))!;
    expect(loser.status).toBe("merged");
    expect(loser.review).toBeUndefined();
  });

  /** Marks an FAQ needs_review directly, as a publish would, with the given stale sections. */
  async function flag(
    id: string,
    staleSections: { policyId: unknown; sectionId: string }[],
    at: Date,
  ) {
    const policyVersionId = org.newId();
    await root.collection(collections.faqs).updateOne(
      { _id: oid(id) },
      {
        $set: { status: "needs_review", review: { staleSections, policyVersionId, flaggedAt: at } },
        $inc: { version: 1 },
      },
    );
    return policyVersionId;
  }

  it("passes a merged FAQ's review mark to the FAQ kept, so its stale links stay flagged", async () => {
    const { policyId, sectionIds } = await publishedPolicy();
    const link = { policyId: oid(policyId), sectionId: sectionIds[0]! };
    const from = await newFaq({ linkedSections: [{ policyId, sectionId: sectionIds[0]! }] });
    const into = await newFaq();
    const flaggedBy = await flag(from, [link], new Date("2026-12-01T10:00:00Z"));

    const done = await merge(from, into, [2, 1]);
    const kept = (await faqOf(into))!;
    expect(kept).toMatchObject({ status: "needs_review", version: done.version });
    expect(kept.review).toEqual({
      staleSections: [link],
      policyVersionId: flaggedBy,
      flaggedAt: new Date("2026-12-01T10:00:00Z"),
    });
    const event = (await auditOf(into)).find((entry) => entry.action === "faq.merge");
    expect(event?.after).toMatchObject({ status: "needs_review" });
    expect((await faqOf(from))?.review).toBeUndefined();
  });

  it("joins both marks when both need review, keeping the later flag", async () => {
    const { policyId, sectionIds } = await publishedPolicy();
    const [a, b] = sectionIds.map((sectionId) => ({ policyId: oid(policyId), sectionId }));
    const from = await newFaq();
    const into = await newFaq();
    await flag(from, [a!, b!], new Date("2026-12-01T10:00:00Z"));
    const later = await flag(into, [a!], new Date("2026-12-02T10:00:00Z"));

    await merge(from, into, [2, 2]);
    const kept = (await faqOf(into))!;
    expect(kept.status).toBe("needs_review");
    expect(kept.review.staleSections).toEqual([a, b]);
    expect(kept.review.policyVersionId).toEqual(later);
  });

  it("leaves the kept FAQ's own mark as it was when the merged one has none", async () => {
    const from = await newFaq();
    const into = await newFaq();
    const stale = [{ policyId: org.newId(), sectionId: "1a2b3c4d5e6f7a8b" }];
    await flag(into, stale, new Date("2026-12-02T10:00:00Z"));
    const before = (await faqOf(into))!.review;
    await merge(from, into, [1, 2]);
    expect(await faqOf(into)).toMatchObject({ status: "needs_review", review: before });
  });

  it("keeps an unflagged merge active", async () => {
    const [from, into] = [await newFaq(), await newFaq()];
    await merge(from, into);
    const kept = (await faqOf(into))!;
    expect(kept.status).toBe("active");
    expect(kept.review).toBeUndefined();
  });

  it("refuses an FAQ into itself, into or from a merged FAQ, and writes nothing", async () => {
    const [a, b, c] = [await newFaq(), await newFaq(), await newFaq()];
    await merge(a, b);
    const before = await stateOf([a, b, c]);
    await expect(merge(c, c)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(merge(c, a, [1, 2])).rejects.toMatchObject({ code: "invalid_input" });
    await expect(merge(a, c, [2, 1])).rejects.toMatchObject({ code: "invalid_input" });
    await expect(merge(c, "64b7f0c2a1b2c3d4e5f60799")).rejects.toMatchObject({
      code: "not_found",
    });
    expect(await stateOf([a, b, c])).toEqual(before);
  });

  it("conflicts with a change made since either page was opened, and writes nothing", async () => {
    const [from, into, earlier] = [await newFaq(), await newFaq(), await newFaq()];
    await merge(earlier, from);
    await service.editFaq(writer, into, 1, input({ question: "Edited meanwhile" }), {
      reason: "Clearer",
      requestId: requestId(),
    });
    const before = await stateOf([from, into, earlier]);
    await expect(merge(from, into, [1, 1])).rejects.toMatchObject({ code: "conflict" });
    await expect(merge(from, into, [1, 2])).rejects.toMatchObject({ code: "conflict" });
    expect(await stateOf([from, into, earlier])).toEqual(before);
  });

  it("refuses a result over the phrasing limit rather than cutting it", async () => {
    const many = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${prefix} phrasing ${index}`);
    const into = await newFaq({ phrasings: many("Survivor", 30) });
    const from = await newFaq({ phrasings: many("Merged", 20) });
    const before = await stateOf([from, into]);
    await expect(merge(from, into)).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("more than 50 phrasings"),
    });
    expect(await stateOf([from, into])).toEqual(before);
  });

  it("refuses a result over the link limit rather than cutting it", async () => {
    const { policyId } = await service.createPolicy(writer, {
      slug: `merge-links-${++sequence}`,
      title: "Many sections",
    });
    const { sectionIds } = await service.saveDraft(writer, policyId, 1, {
      title: "Many sections",
      sections: Array.from({ length: 21 }, (_, index) => ({
        heading: `Section ${index}`,
        body: `Text ${index}.`,
      })),
    });
    await service.publish(writer, policyId, 2, "First issue");
    const links = sectionIds.map((sectionId) => ({ policyId, sectionId }));
    const into = await newFaq({ linkedSections: links.slice(0, 11) });
    const from = await newFaq({ linkedSections: links.slice(11) });
    const before = await stateOf([from, into]);
    await expect(merge(from, into)).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("more than 20 sections"),
    });
    expect(await stateOf([from, into])).toEqual(before);
  });

  it("is refused for an account that is not an HR member", async () => {
    const employee = await addMember(root, org, {});
    const [from, into] = [await newFaq(), await newFaq()];
    await expect(
      service.mergeFaq(actingUser({ userId: employee.authUserId }), from, 1, into, 1, {
        reason: "Same",
        requestId: requestId(),
      }),
    ).rejects.toMatchObject({ code: "not_authorized" });
  });
});

describe("splitting an FAQ", () => {
  const split = (from: string, version: number, change: Partial<FaqInput>) =>
    service.splitFaq(writer, from, version, input(change), {
      reason: "Different question",
      requestId: requestId(),
    });

  it("moves exactly the chosen phrasings to a new FAQ, with both histories", async () => {
    const source = await newFaq(
      { phrasings: ["Carry over days", "Unused leave", "Book leave"] },
      otherWriter,
    );
    const done = await split(source, 1, {
      question: "What happens to unused leave?",
      phrasings: ["carry OVER days", "Unused leave"],
    });
    expect(done).toMatchObject({ version: 1, number: 1, sourceVersion: 2 });

    const created = (await faqOf(done.faqId))!;
    expect(created.question).toBe("What happens to unused leave?");
    expect(created.status).toBe("active");
    expect(created.phrasings.map((p: { text: string }) => p.text)).toEqual([
      "Carry over days",
      "Unused leave",
    ]);
    expect(created.phrasings.every((p: { addedBy: string }) => p.addedBy !== writerId)).toBe(true);
    expect((await faqOf(source))!.phrasings.map((p: { text: string }) => p.text)).toEqual([
      "Book leave",
    ]);

    const sourceVersions = await versionsOf(source);
    expect(sourceVersions.map((version) => version.kind)).toEqual(["create", "split"]);
    expect(sourceVersions[0]!.snapshot.phrasings).toHaveLength(3);
    expect(sourceVersions[1]).toMatchObject({
      changedBy: writerId,
      reason: `Split into FAQ ${done.faqId}: Different question`,
    });
    expect((await versionsOf(done.faqId))[0]).toMatchObject({
      kind: "split",
      changedBy: writerId,
      reason: `Split from FAQ ${source}: Different question`,
    });
    expect((await eventsOf(done.faqId)).map((event) => event.kind)).toEqual(["faq.created"]);
    const [sourceAudit, newAudit] = [
      (await auditOf(source)).at(-1)!,
      (await auditOf(done.faqId))[0]!,
    ];
    expect(sourceAudit.requestId).toBe(newAudit.requestId);
    expect(newAudit).toMatchObject({ action: "faq.split" });
  });

  it("refuses a phrasing the source does not have, none at all, or a merged source", async () => {
    const [source, into] = [await newFaq({ phrasings: ["Only one"] }), await newFaq()];
    const before = await stateOf([source]);
    await expect(split(source, 1, { phrasings: ["Something else"] })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(split(source, 1, { phrasings: [] })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(split(source, 2, { phrasings: ["Only one"] })).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await stateOf([source])).toEqual(before);
    await merge(source, into);
    await expect(split(source, 2, { phrasings: ["Only one"] })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
