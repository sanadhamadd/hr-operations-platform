import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import {
  createContentService,
  SuggestionNotPending,
  type ContentService,
  type FaqInput,
} from "@/lib/data/internal/privileged/content-service";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import {
  createSuggestionService,
  type SuggestionService,
} from "@/lib/data/internal/privileged/suggestion-service";

import { addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import type { TestDatabase } from "./support";

// The audience rule is server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

const dayMs = 86_400_000;
type Member = { authUserId: string; person: Document };

let db: TestDatabase;
let root: Db;
let org: Org;
let content: ContentService;
let suggestionsDb: Db;
let suggestions: SuggestionService;
let employee: Member;
let hr: Member;
let otherHr: Member;

const as = (member: { authUserId: string }) => actingUser({ userId: member.authUserId });
const requestId = () => randomUUID();
const collection = (name: string) => root.collection<Document>(name);
const byId = (name: string, id: string) => collection(name).findOne({ _id: id as never });
const daysAgo = (n: number) => new Date(Date.now() - n * dayMs);
let sequence = 0;
const faqInput = (change: Partial<FaqInput> = {}): FaqInput => ({
  question: `Suggested on ${++sequence}?`,
  answer: `Answer ${sequence}.`,
  audiences: ["all"],
  phrasings: [],
  linkedSections: [],
  ...change,
});
const codeOf = (result: PromiseSettledResult<unknown>) =>
  result.status === "fulfilled"
    ? "ok"
    : result.reason instanceof SuggestionNotPending
      ? result.reason.state
      : (result.reason as { code?: string }).code;
async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
  return codeOf((await Promise.allSettled([promise]))[0]);
}

/** A new FAQ for everyone; its id and version. */
const newFaq = () => content.createFaq(as(hr), faqInput(), { requestId: requestId() });
/** The suggester's suggestion for the FAQ, sent at `at`; its id. */
/** Each send is by a new member unless one is named, so no one reaches the daily limit. */
async function suggest(faqId: string, suggester?: Member, at?: Date) {
  const by = suggester ?? (await addMember(root, org));
  const service = at
    ? createSuggestionService({ client: suggestionsDb.client, database: db.name, now: () => at })
    : suggestions;
  const { id } = await service.suggest(
    as(by),
    faqId,
    { reason: "The carry-over rule is missing.", wording: "Carry over five days." },
    { requestId: requestId() },
  );
  return id;
}
/** HR's approval of the suggestion with an edit of the FAQ at `version`. */
const approve = (by: Member, id: string, faqId: string, version: number) =>
  content.approveSuggestion(
    as(by),
    id,
    { faqId, version, faq: faqInput(), reason: "From a suggestion" },
    { requestId: requestId() },
  );
const reject = (by: Member, id: string, note = "Already covered by the leave policy.") =>
  content.rejectSuggestion(as(by), id, note, { requestId: requestId() });
/** What a decision wrote: audit events, outbox events and FAQ versions. */
async function written(id: string, faqId: string) {
  return {
    audits: await collection(collections.auditEvents).countDocuments({
      action: "suggestions.decided",
      "target.id": id,
    }),
    events: await collection(collections.suggestionEvents).countDocuments({ suggestionRef: id }),
    versions: await collection(collections.faqVersions).countDocuments({
      $expr: { $eq: [{ $toString: "$faqId" }, faqId] },
    }),
  };
}

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const contentAdmin = await db.as("contentAdmin");
  suggestionsDb = await db.as("suggestions");
  content = createContentService({ client: contentAdmin.client, database: db.name });
  suggestions = createSuggestionService({ client: suggestionsDb.client, database: db.name });
  org = await addOrg(root);
  employee = await addMember(root, org);
  hr = await addMember(root, org, { role: "hr", permissions: [] });
  otherHr = await addMember(root, org, { role: "hr", permissions: [] });
}, 120_000);

afterAll(async () => {
  await db?.drop();
});

describe("approving a suggestion", () => {
  it("writes HR's edit as the FAQ's next version, the decision, an audit event and the suggester's outbox event", async () => {
    const faq = await newFaq();
    const id = await suggest(faq.faqId, employee);
    const result = await approve(hr, id, faq.faqId, faq.version);
    expect(result).toEqual({ faqId: faq.faqId, version: 2, number: 2 });
    expect(await byId(collections.faqSuggestions, id)).toMatchObject({
      state: "approved",
      faqVersionNumber: 1,
      faqVersionAfter: 2,
      decidedBy: { personId: hr.person._id, authUserId: hr.authUserId },
    });
    const audit = await collection(collections.auditEvents).findOne({
      action: "suggestions.decided",
      "target.id": id,
    });
    expect(audit).toMatchObject({
      actor: { kind: "person", authUserId: hr.authUserId, role: "hr" },
      target: { type: "faq_suggestion", id },
      before: { state: "pending" },
      after: { state: "approved", faqVersionAfter: 2 },
    });
    expect(
      await collection(collections.suggestionEvents).find({ suggestionRef: id }).toArray(),
    ).toEqual([expect.objectContaining({ suggesterId: employee.authUserId, kind: "approved" })]);
    // The FAQ's own edit is audited as editFaq audits it.
    expect(
      await collection(collections.auditEvents).countDocuments({
        action: "faq.edit",
        "after.number": 2,
        $expr: { $eq: [{ $toString: "$target.id" }, faq.faqId] },
      }),
    ).toBe(1);
    for (const record of [
      audit,
      ...(await collection(collections.suggestionEvents).find({ suggestionRef: id }).toArray()),
    ]) {
      expect(JSON.stringify(record)).not.toMatch(/carry-over|Carry over/);
    }
  });

  it("checks the version the editor opened and only records the one the suggester saw", async () => {
    const faq = await newFaq();
    const id = await suggest(faq.faqId);
    // The FAQ changed after the suggestion: an approval at the new version saves.
    const edited = await content.editFaq(as(otherHr), faq.faqId, faq.version, faqInput(), {
      reason: "Meanwhile",
      requestId: requestId(),
    });
    // Another HR edit between opening and saving: "changed", and nothing is written.
    const stale = await refusal(approve(hr, id, faq.faqId, faq.version));
    expect(stale).toBe("conflict");
    expect(await written(id, faq.faqId)).toEqual({ audits: 0, events: 0, versions: 2 });
    expect(await byId(collections.faqSuggestions, id)).toMatchObject({ state: "pending" });
    await approve(hr, id, faq.faqId, edited.version);
    expect(await byId(collections.faqSuggestions, id)).toMatchObject({
      faqVersionNumber: 1,
      faqVersionAfter: 3,
    });
  });

  it("holds the edit to the FAQ's own rules, writing nothing", async () => {
    const faq = await newFaq();
    const id = await suggest(faq.faqId);
    for (const bad of [
      faqInput({ question: "" }),
      faqInput({ audiences: [String(org.newId())] }),
      faqInput({ linkedSections: [{ policyId: String(org.newId()), sectionId: "s-1" }] }),
      faqInput({ linkedForm: String(org.newId()) }),
    ]) {
      expect(
        await refusal(
          content.approveSuggestion(
            as(hr),
            id,
            { faqId: faq.faqId, version: faq.version, faq: bad, reason: "From a suggestion" },
            { requestId: requestId() },
          ),
        ),
      ).toBe("invalid_input");
    }
    expect(await written(id, faq.faqId)).toEqual({ audits: 0, events: 0, versions: 1 });
  });

  it("edits the FAQ the suggestion's was merged into, and refuses any other", async () => {
    const merged = await newFaq();
    const survivor = await newFaq();
    const other = await newFaq();
    const id = await suggest(merged.faqId);
    const into = await content.mergeFaq(
      as(hr),
      merged.faqId,
      merged.version,
      survivor.faqId,
      survivor.version,
      { reason: "Same topic", requestId: requestId() },
    );
    expect(await refusal(approve(hr, id, other.faqId, other.version))).toBe("invalid_input");
    // The merged FAQ itself can no longer change.
    expect(await refusal(approve(hr, id, merged.faqId, merged.version + 1))).toMatch(
      /invalid_input|conflict/,
    );
    await expect(approve(hr, id, survivor.faqId, into.version)).resolves.toMatchObject({
      faqId: survivor.faqId,
    });
  });
});

describe("rejecting a suggestion", () => {
  it("keeps HR's note until 90 days after the suggestion was sent, however late, and tells the suggester", async () => {
    const faq = await newFaq();
    const id = await suggest(faq.faqId, employee, daysAgo(80));
    await reject(hr, id, "Line one\r\nline two  ");
    const outline = await byId(collections.faqSuggestions, id);
    expect(outline).toMatchObject({ state: "rejected" });
    expect(outline).not.toHaveProperty("faqVersionAfter");
    const words = await byId(collections.faqSuggestionTexts, id);
    expect(words).toMatchObject({ decisionNote: "Line one\nline two" });
    expect(words?.expiresAt).toEqual(outline?.expiresAt);
    expect(outline?.expiresAt.getTime() - outline?.createdAt.getTime()).toBe(90 * dayMs);
    expect(await written(id, faq.faqId)).toEqual({ audits: 1, events: 1, versions: 1 });
    expect(
      await collection(collections.auditEvents).findOne({
        action: "suggestions.decided",
        "target.id": id,
      }),
    ).toMatchObject({ after: { state: "rejected" } });
    expect(
      JSON.stringify(
        await collection(collections.auditEvents).findOne({
          action: "suggestions.decided",
          "target.id": id,
        }),
      ),
    ).not.toContain("Line one");
    // The outbox event holds ids, the kind and the time: no note, no suggested words.
    const [event] = await collection(collections.suggestionEvents)
      .find({ suggestionRef: id })
      .toArray();
    expect(Object.keys(event).sort()).toEqual([
      "_id",
      "at",
      "kind",
      "suggesterId",
      "suggestionRef",
    ]);
    expect(JSON.stringify(event)).not.toMatch(/Line one|carry-over|Carry over/);
  });

  it("takes a note of 1 to 1,000 characters by the text rule", async () => {
    const id = await suggest((await newFaq()).faqId);
    for (const bad of ["   ", "x".repeat(1001), "Has <b>markup</b>", "hidden\u200bcharacter", 5]) {
      expect(await refusal(reject(hr, id, bad as never))).toBe("invalid_input");
    }
    expect(await byId(collections.faqSuggestions, id)).toMatchObject({ state: "pending" });
    await reject(hr, id, "x".repeat(1000));
  });
});

describe("who may decide, and when", () => {
  it("refuses anyone but HR, an unknown or malformed id, and writes nothing", async () => {
    const faq = await newFaq();
    const id = await suggest(faq.faqId);
    expect(await refusal(reject(employee, id))).toBe("not_authorized");
    expect(await refusal(approve(employee, id, faq.faqId, faq.version))).toBe("not_authorized");
    expect(await refusal(reject(hr, randomUUID()))).toBe("not_found");
    for (const bad of ["not-a-uuid", { $ne: "" }]) {
      expect(await refusal(reject(hr, bad as never))).toBe("invalid_input");
    }
    expect(await written(id, faq.faqId)).toEqual({ audits: 0, events: 0, versions: 1 });
  });

  it("refuses an HR member's own suggestion, made before joining HR or under another account", async () => {
    const faq = await newFaq();
    const joiner = await addMember(root, org);
    const id = await suggest(faq.faqId, joiner);
    await collection(collections.memberships).updateOne(
      { _id: joiner.authUserId as never },
      { $set: { role: "hr", permissions: [] } },
    );
    expect(await refusal(reject(joiner, id))).toBe("self_change");
    expect(await refusal(approve(joiner, id, faq.faqId, faq.version))).toBe("self_change");
    // The same person's suggestion under an account they no longer hold.
    const earlier = randomUUID();
    const sent = new Date();
    await collection(collections.faqSuggestions).insertOne({
      _id: earlier as never,
      faqId: (
        await collection(collections.faqs).findOne({
          $expr: { $eq: [{ $toString: "$_id" }, faq.faqId] },
        })
      )?._id,
      faqVersionNumber: 1,
      authUserId: randomUUID(),
      personId: hr.person._id,
      attempt: 0,
      state: "pending",
      createdAt: sent,
      expiresAt: new Date(sent.getTime() + 90 * dayMs),
    });
    expect(await refusal(reject(hr, earlier))).toBe("self_change");
    // And one from this account, whatever person it names.
    const mine = randomUUID();
    await collection(collections.faqSuggestions).insertOne({
      ...(await byId(collections.faqSuggestions, earlier)),
      _id: mine as never,
      authUserId: otherHr.authUserId,
      personId: (await addMember(root, org)).person._id,
    });
    expect(await refusal(reject(otherHr, mine))).toBe("self_change");
    // Anyone else in HR may decide it; with its words gone, the decision stands without the note.
    await reject(otherHr, earlier);
    expect(await byId(collections.faqSuggestions, earlier)).toMatchObject({ state: "rejected" });
    expect(await byId(collections.faqSuggestionTexts, earlier)).toBeNull();
    expect(await written(id, faq.faqId)).toEqual({ audits: 0, events: 0, versions: 1 });
  });

  it("refuses a suggestion past its 90 days, withdrawn, or already decided", async () => {
    const faq = await newFaq();
    const expired = await suggest(faq.faqId, employee, daysAgo(91));
    expect(await refusal(reject(hr, expired))).toBe("expired");
    expect(await refusal(approve(hr, expired, faq.faqId, faq.version))).toBe("expired");
    const withdrawn = await suggest(faq.faqId, employee);
    await suggestions.withdraw(as(employee), withdrawn, { requestId: requestId() });
    expect(await refusal(approve(hr, withdrawn, faq.faqId, faq.version))).toBe("withdrawn");
    expect(await refusal(reject(hr, withdrawn))).toBe("withdrawn");
    const decided = await suggest(faq.faqId);
    await reject(hr, decided);
    expect(await refusal(reject(otherHr, decided))).toBe("decided");
    expect(await refusal(approve(otherHr, decided, faq.faqId, faq.version))).toBe("decided");
    expect(await written(decided, faq.faqId)).toEqual({ audits: 1, events: 1, versions: 1 });
  });
});

describe("races", () => {
  it("keeps the decision when a withdrawal and a decision have both committed", async () => {
    const faq = await newFaq();
    const suggester = await addMember(root, org);
    const id = await suggest(faq.faqId, suggester);
    await approve(hr, id, faq.faqId, faq.version);
    // A withdrawal committed at the same moment, as a race can leave it.
    await collection(collections.faqSuggestionWithdrawals).insertOne({
      _id: id as never,
      authUserId: suggester.authUserId,
      at: new Date(),
    });
    expect(await byId(collections.faqSuggestions, id)).toMatchObject({ state: "approved" });
    // Nothing can decide it again, and the withdrawal changes nothing HR wrote.
    expect(await refusal(reject(otherHr, id))).toBe("decided");
    expect(await written(id, faq.faqId)).toEqual({ audits: 1, events: 1, versions: 2 });
  });

  it("lets one of two to five concurrent decisions stand: one audit event, one outbox event", async () => {
    for (let deciders = 2; deciders <= 5; deciders++) {
      const faq = await newFaq();
      const id = await suggest(faq.faqId, await addMember(root, org));
      const hrs = [
        hr,
        otherHr,
        ...(await Promise.all(
          Array.from({ length: deciders - 2 }, () =>
            addMember(root, org, { role: "hr", permissions: [] }),
          ),
        )),
      ];
      const results = await Promise.allSettled(
        hrs.map((by, n) =>
          n % 2 === 0 ? approve(by, id, faq.faqId, faq.version) : reject(by, id),
        ),
      );
      expect(results.map(codeOf).sort()).toEqual(
        ["ok", ...Array(deciders - 1).fill("decided")].sort(),
      );
      const { audits, events, versions } = await written(id, faq.faqId);
      expect({ audits, events }).toEqual({ audits: 1, events: 1 });
      const state = (await byId(collections.faqSuggestions, id))?.state;
      // An FAQ version only when the approval won.
      expect(versions).toBe(state === "approved" ? 2 : 1);
    }
  });

  it("lets one of two approvals of different suggestions on one FAQ save; the other is told it changed", async () => {
    const faq = await newFaq();
    const first = await suggest(faq.faqId, await addMember(root, org));
    const second = await suggest(faq.faqId, await addMember(root, org));
    const results = await Promise.allSettled([
      approve(hr, first, faq.faqId, faq.version),
      approve(otherHr, second, faq.faqId, faq.version),
    ]);
    expect(results.map(codeOf).sort()).toEqual(["conflict", "ok"]);
    const states = [
      (await byId(collections.faqSuggestions, first))?.state,
      (await byId(collections.faqSuggestions, second))?.state,
    ].sort();
    expect(states).toEqual(["approved", "pending"]);
  });

  it("lets a withdrawal and a decision race: the decision stands or is refused, never half", async () => {
    for (let round = 0; round < 5; round++) {
      const faq = await newFaq();
      const suggester = await addMember(root, org);
      const id = await suggest(faq.faqId, suggester);
      const [withdrawal, decision] = await Promise.allSettled([
        suggestions.withdraw(as(suggester), id, { requestId: requestId() }),
        approve(hr, id, faq.faqId, faq.version),
      ]);
      const state = (await byId(collections.faqSuggestions, id))?.state;
      if (decision.status === "fulfilled") {
        // Committed together, both stand: the decision is what the outline says.
        expect(state).toBe("approved");
        expect(await written(id, faq.faqId)).toEqual({ audits: 1, events: 1, versions: 2 });
      } else {
        expect(codeOf(decision)).toBe("withdrawn");
        expect(withdrawal.status).toBe("fulfilled");
        expect(state).toBe("pending");
        expect(await written(id, faq.faqId)).toEqual({ audits: 0, events: 0, versions: 1 });
      }
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
