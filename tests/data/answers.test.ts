import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  buildAnswer,
  checkCitations,
  relatedPassages,
  type Citation,
} from "@/lib/data/access/answers";
import { collections } from "@/lib/data/internal/collections";
import type { Db } from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";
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

// The reads are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

/*
 * Evidence answers against the real container: an FAQ's answer and the policy passages it links
 * to, each from the policy's current published version, with citations read again for the asker.
 */

let db: TestDatabase;
let root: Db;
let org: Org;
let service: ContentService;
let writer: ReturnType<typeof actingUser>;
let employee: Capabilities;
let manager: Capabilities;

beforeAll(async () => {
  const opened = await useAppDatabase(import.meta.url);
  db = opened.db;
  root = opened.root;
  const contentAdmin = await db.as("contentAdmin");
  service = createContentService({ client: contentAdmin.client, database: db.name });
  org = await addOrg(opened.root);
  const hr = await addMember(opened.root, org, { role: "hr", permissions: [] });
  writer = actingUser({ userId: hr.authUserId });
  const managerMember = await addMember(opened.root, org, { role: "manager" });
  const employeeMember = await addMember(
    opened.root,
    org,
    {},
    { managerId: managerMember.person._id },
  );
  employee = await capsFor(sessionFor(employeeMember.authUserId));
  manager = await capsFor(sessionFor(managerMember.authUserId));
});

afterAll(async () => {
  await db?.drop();
});

let sequence = 0;
const requestId = () => `req-answers-${++sequence}`;

type Policy = { policyId: string; slug: string; ids: Record<string, string>; version: number };

/** A policy with sections A and B, published unless `publish` is false. */
async function policyWith(publish = true): Promise<Policy> {
  const slug = `answers-policy-${++sequence}`;
  const { policyId } = await service.createPolicy(writer, { slug, title: "Leave" });
  const { sectionIds, version } = await service.saveDraft(writer, policyId, 1, {
    title: "Leave",
    sections: [
      { heading: "Carry-over", body: "Up to five days carry over." },
      { heading: "Booking", body: "Book two weeks ahead." },
    ],
  });
  const policy = { policyId, slug, ids: { A: sectionIds[0]!, B: sectionIds[1]! }, version };
  if (publish) policy.version = (await service.publish(writer, policyId, version, "First")).version;
  return policy;
}

/** Publishes the policy again with the sections given, by key, with new bodies. */
async function republish(policy: Policy, keys: string[], body = "Changed text.") {
  const { version } = await service.saveDraft(writer, policy.policyId, policy.version, {
    title: "Leave",
    sections: keys.map((key) => ({ sectionId: policy.ids[key], heading: key, body })),
  });
  const done = await service.publish(writer, policy.policyId, version, "Next");
  policy.version = done.version;
  return done.versionId;
}

async function faqWith(change: Partial<FaqInput> = {}) {
  return service.createFaq(
    writer,
    {
      question: `Question ${++sequence}?`,
      answer: "Twenty-five days.",
      audiences: ["all"],
      phrasings: [],
      linkedSections: [],
      ...change,
    },
    { requestId: requestId() },
  );
}

const linksTo = (policy: Policy, ...keys: string[]) =>
  keys.map((key) => ({ policyId: policy.policyId, sectionId: policy.ids[key]! }));

describe("an evidence answer", () => {
  it("quotes each linked section from the policy's current published version, and cites it", async () => {
    const policy = await policyWith();
    const { faqId, version } = await faqWith({ linkedSections: linksTo(policy, "A", "B") });
    const first = await buildAnswer(employee, faqId);
    expect(first?.faq).toEqual({
      id: faqId,
      version,
      question: expect.stringMatching(/^Question/),
      answer: "Twenty-five days.",
      underReview: false,
    });
    expect(first?.passages.map((passage) => passage.body)).toEqual([
      "Up to five days carry over.",
      "Book two weeks ahead.",
    ]);
    expect(Object.keys(first!.passages[0]!).sort()).toEqual(
      ["body", "heading", "policyId", "sectionId", "slug", "title", "versionId"].sort(),
    );

    const versionId = await republish(policy, ["A", "B"]);
    const after = await buildAnswer(employee, faqId);
    expect(after?.passages.map((passage) => [passage.versionId, passage.body])).toEqual([
      [versionId, "Changed text."],
      [versionId, "Changed text."],
    ]);
    expect(after?.citations).toEqual([
      { kind: "faq", id: faqId, version: after!.faq.version },
      ...["A", "B"].map((key) => ({
        kind: "policy_section",
        policyId: policy.policyId,
        versionId,
        sectionId: policy.ids[key],
      })),
    ]);
  });

  it("never cites a section the current published version no longer has", async () => {
    const policy = await policyWith();
    const { faqId } = await faqWith({ linkedSections: linksTo(policy, "A", "B") });
    await republish(policy, ["A"]);
    const answer = await buildAnswer(employee, faqId);
    expect(answer?.passages.map((passage) => passage.sectionId)).toEqual([policy.ids.A]);
    expect(answer?.citations.map((citation) => citation.kind)).toEqual(["faq", "policy_section"]);
  });

  it("never cites a policy with no published version", async () => {
    // The content service links only published sections, so the link is written as a policy
    // that was never published would leave it.
    const policy = await policyWith(false);
    const { faqId } = await faqWith();
    const ObjectIdClass = (org.newId() as object).constructor as new (hex: string) => unknown;
    await root.collection(collections.faqs).updateOne(
      { _id: new ObjectIdClass(faqId) as never },
      {
        $set: {
          linkedSections: [
            { policyId: new ObjectIdClass(policy.policyId), sectionId: policy.ids.A },
          ],
        },
      },
    );
    const answer = await buildAnswer(employee, faqId);
    expect(answer?.passages).toEqual([]);
    expect(answer?.citations).toEqual([{ kind: "faq", id: faqId, version: answer!.faq.version }]);
    expect(
      await checkCitations(employee, [
        {
          kind: "policy_section",
          policyId: policy.policyId,
          versionId: policy.policyId,
          sectionId: policy.ids.A,
        },
      ]),
    ).toEqual([]);
  });

  it("cites the FAQ a merged one leads to, never the merged one", async () => {
    const merged = await faqWith();
    const survivor = await faqWith({ answer: "The surviving answer." });
    await service.mergeFaq(writer, merged.faqId, merged.version, survivor.faqId, survivor.version, {
      reason: "Same question",
      requestId: requestId(),
    });
    const answer = await buildAnswer(employee, merged.faqId);
    expect(answer?.faq.id).toBe(survivor.faqId);
    expect(answer?.faq.answer).toBe("The surviving answer.");
    expect(JSON.stringify(answer)).not.toContain(merged.faqId);
    expect(await checkCitations(employee, [{ kind: "faq", id: merged.faqId, version: 2 }])).toEqual(
      [],
    );
  });

  it("gives no answer for an FAQ outside the asker's audiences, or a malformed id", async () => {
    const forManagers = await faqWith({ audiences: ["managers"] });
    expect(await buildAnswer(employee, forManagers.faqId)).toBeNull();
    expect((await buildAnswer(manager, forManagers.faqId))?.faq.id).toBe(forManagers.faqId);
    expect(
      await checkCitations(employee, [
        { kind: "faq", id: forManagers.faqId, version: forManagers.version },
      ]),
    ).toEqual([]);
    for (const wrong of ["", "nope", "0".repeat(23), { $ne: null }]) {
      expect(await buildAnswer(employee, wrong as never)).toBeNull();
    }
  });
});

describe("checking citations", () => {
  it("drops a stale FAQ version and a section from a replaced policy version", async () => {
    const policy = await policyWith();
    const { faqId, version } = await faqWith({ linkedSections: linksTo(policy, "A") });
    const before = (await buildAnswer(employee, faqId))!;
    expect(await checkCitations(employee, before.citations)).toEqual(before.citations);

    const edited = await service.editFaq(
      writer,
      faqId,
      version,
      {
        question: before.faq.question,
        answer: "Thirty days.",
        audiences: ["all"],
        phrasings: [],
        linkedSections: linksTo(policy, "A"),
      },
      { reason: "New rule", requestId: requestId() },
    );
    expect(edited.version).toBeGreaterThan(version);
    await republish(policy, ["A", "B"]);
    expect(await checkCitations(employee, before.citations)).toEqual([]);
    const now = (await buildAnswer(employee, faqId))!;
    expect(await checkCitations(employee, now.citations)).toEqual(now.citations);
  });

  it("keeps a section only if the FAQ the list leads with links it", async () => {
    const policy = await policyWith();
    const both = await faqWith({ linkedSections: linksTo(policy, "A", "B") });
    const [, sectionA, sectionB] = (await buildAnswer(employee, both.faqId))!.citations;
    const onlyA = await faqWith({ linkedSections: linksTo(policy, "A") });
    const lead: Citation = { kind: "faq", id: onlyA.faqId, version: onlyA.version };
    // B is a real, current section, but this FAQ does not link it: an answer never cites it.
    expect(await checkCitations(employee, [lead, sectionA, sectionB])).toEqual([lead, sectionA]);
    // A lead FAQ that no longer holds ties the sections to nothing.
    expect(
      await checkCitations(employee, [{ ...lead, version: lead.version + 5 }, sectionA, sectionB]),
    ).toEqual([]);
    // A list with no FAQ citation, as related passages are, is checked section by section.
    expect(await checkCitations(employee, [sectionA, sectionB])).toEqual([sectionA, sectionB]);
  });

  it("keeps only well-formed citations, copied key by key, and at most 50", async () => {
    const policy = await policyWith();
    const { faqId, version } = await faqWith({ linkedSections: linksTo(policy, "A") });
    const good: Citation = { kind: "faq", id: faqId, version };
    const kept = await checkCitations(employee, [
      { ...good, extra: "never kept" },
      { kind: "faq", id: { $ne: null }, version },
      { kind: "faq", id: faqId, version: "1" },
      { kind: "policy_section", policyId: policy.policyId, versionId: "x", sectionId: "y" },
      { kind: "other" },
      null,
      "faq",
    ]);
    expect(kept).toEqual([good]);
    expect(await checkCitations(employee, "not a list")).toEqual([]);
    expect(
      await checkCitations(
        employee,
        Array.from({ length: 60 }, () => good),
      ),
    ).toHaveLength(50);
  });

  it("refuses an object that is not capabilities", async () => {
    const forged = Object.freeze({ ...employee });
    await expect(checkCitations(forged, [])).rejects.toThrow(TypeError);
    await expect(buildAnswer(forged, "0".repeat(24))).rejects.toThrow(TypeError);
    await expect(relatedPassages(forged, [])).rejects.toThrow(TypeError);
  });
});

describe("an answer HR is reviewing", () => {
  it("is flagged while a policy publish has the FAQ under review, and not once HR confirms it", async () => {
    const policy = await policyWith();
    const { faqId } = await faqWith({ linkedSections: linksTo(policy, "A") });
    expect((await buildAnswer(employee, faqId))?.faq.underReview).toBe(false);

    await republish(policy, ["A", "B"]);
    const flagged = await buildAnswer(employee, faqId);
    expect(flagged?.faq.underReview).toBe(true);
    expect(flagged?.passages.map((passage) => passage.body)).toEqual(["Changed text."]);

    await service.confirmFaq(writer, faqId, flagged!.faq.version, { requestId: requestId() });
    expect((await buildAnswer(employee, faqId))?.faq.underReview).toBe(false);
  });
});

describe("related passages", () => {
  it("quotes named sections from the current published version, checked, at most three", async () => {
    const policy = await policyWith();
    const other = await policyWith();
    const refs = [
      { policyId: policy.policyId, sectionId: policy.ids.A },
      { policyId: policy.policyId, sectionId: policy.ids.A },
      { policyId: other.policyId, sectionId: other.ids.B },
      { policyId: policy.policyId, sectionId: policy.ids.B },
    ];
    const passages = await relatedPassages(employee, refs);
    expect(passages.map((passage) => [passage.policyId, passage.sectionId])).toEqual([
      [policy.policyId, policy.ids.A],
      [other.policyId, other.ids.B],
    ]);
    expect(passages[0]?.body).toBe("Up to five days carry over.");

    // Only the first three refs are read, so the fourth never shows; once A is gone, neither does it.
    const versionId = await republish(policy, ["B"]);
    expect((await relatedPassages(employee, refs)).map((passage) => passage.sectionId)).toEqual([
      other.ids.B,
    ]);
    const sectionB = await relatedPassages(employee, [refs[3]]);
    expect(sectionB.map((passage) => [passage.sectionId, passage.versionId])).toEqual([
      [policy.ids.B, versionId],
    ]);
  });

  it("names nothing for an unpublished policy or anything not shaped like a section's ids", async () => {
    const unpublished = await policyWith(false);
    expect(
      await relatedPassages(employee, [
        { policyId: unpublished.policyId, sectionId: unpublished.ids.A },
        { policyId: { $ne: null }, sectionId: unpublished.ids.A },
        { policyId: unpublished.policyId, sectionId: "../x" },
        null,
        "section",
      ]),
    ).toEqual([]);
    expect(await relatedPassages(employee, "not a list")).toEqual([]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
