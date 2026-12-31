import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  suggestChange,
  SuggestionRefused,
  withdrawSuggestion,
} from "@/lib/data/access/suggestion-changes";
import { mySuggestions } from "@/lib/data/access/suggestions";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import {
  createSuggestionService,
  SuggestionServiceError,
  type SuggestionService,
} from "@/lib/data/internal/privileged/suggestion-service";

import {
  addMember,
  addOrg,
  capsFor,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./access/fixtures";
import type { TestDatabase } from "./support";

// The access modules are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));
// suggestChange reaches the service through suggestionService(), which reads a URL this file has
// no password for; it gets the service the file builds, over the suggestion user's connection.
const shared = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("@/lib/data/internal/privileged/suggestion-service", async (original) => ({
  ...(await original<object>()),
  suggestionService: () => shared.service,
}));

const dayMs = 86_400_000;
type Member = { authUserId: string; person: Document };

let db: TestDatabase;
let root: Db;
let org: Org;
let suggestionsDb: Db;
let service: SuggestionService;
let hr: Member;

const as = (member: { authUserId: string }) => actingUser({ userId: member.authUserId });
const requestId = () => randomUUID();
const input = (
  reason = "The answer misses the carry-over rule.",
  wording: string | null = null,
) => ({
  reason,
  wording,
});
const collection = (name: string) => root.collection<Document>(name);
const byId = (name: string, id: string) => collection(name).findOne({ _id: id as never });
/** `n` days ago. A clock may run behind, never ahead: words kept past 90 days are refused. */
const daysAgo = (n: number) => new Date(Date.now() - n * dayMs);
/** A service whose clock reads `at`. */
const serviceAt = (at: Date) =>
  createSuggestionService({ client: suggestionsDb.client, database: db.name, now: () => at });
const codeOf = (result: PromiseSettledResult<unknown>) =>
  result.status === "fulfilled" ? "ok" : (result.reason as { code?: string }).code;
async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
  return codeOf((await Promise.allSettled([promise]))[0]);
}

let sequence = 0;
/** A published FAQ for `audiences`, at version `number`; its id. */
async function faq(audiences: unknown[] = ["all"], number = 1): Promise<string> {
  const _id = org.newId();
  const at = new Date();
  await collection(collections.faqs).insertOne({
    _id,
    question: `Suggested FAQ ${++sequence}?`,
    answer: "The answer.",
    audiences,
    phrasings: [],
    linkedSections: [],
    status: "active",
    current: { versionId: org.newId(), number },
    createdBy: hr.authUserId,
    createdAt: at,
    updatedAt: at,
    version: 1,
  } as Document);
  return String(_id);
}
const oid = async (id: string) =>
  (await collection(collections.faqs).findOne({ $expr: { $eq: [{ $toString: "$_id" }, id] } }))
    ?._id;
/** A fresh member, so each test starts with no count and nothing waiting. */
const member = (role = "employee", person: Document = {}) =>
  addMember(root, org, { role, ...(role === "hr" ? { permissions: [] } : {}) }, person);
/** Records HR's decision on an outline, as the content service will. */
async function decide(id: string, state: "approved" | "rejected") {
  await collection(collections.faqSuggestions).updateOne({ _id: id as never }, {
    $set: {
      state,
      decidedAt: new Date(),
      decidedBy: { personId: hr.person._id, authUserId: hr.authUserId },
      ...(state === "approved" ? { faqVersionAfter: 2 } : {}),
    },
  } as Document);
}

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  suggestionsDb = await db.as("suggestions");
  service = createSuggestionService({ client: suggestionsDb.client, database: db.name });
  shared.service = service;
  org = await addOrg(root);
  hr = await member("hr");
}, 120_000);

afterAll(async () => {
  await db?.drop();
});

describe("the access functions", () => {
  const capsOf = (someone: Member): Promise<Capabilities> =>
    capsFor(sessionFor(someone.authUserId));

  it("send and withdraw through the service, and give its refusals and outages as codes", async () => {
    const someone = await member();
    const caps = await capsOf(someone);
    const faqId = await faq();
    const { id } = await suggestChange(caps, faqId, input(), { requestId: requestId() });
    const again = await Promise.allSettled([
      suggestChange(caps, faqId, input(), { requestId: requestId() }),
    ]);
    expect(again[0]).toMatchObject({ status: "rejected" });
    const reason = (again[0] as PromiseRejectedResult).reason;
    expect(reason).toBeInstanceOf(SuggestionRefused);
    expect(reason.code).toBe("already_waiting");
    await withdrawSuggestion(caps, id, { requestId: requestId() });
    expect(await byId(collections.faqSuggestionWithdrawals, id)).not.toBeNull();
    expect(
      await refusal(suggestChange(await capsOf(hr), faqId, input(), { requestId: requestId() })),
    ).toBe("not_authorized");

    // Still busy after the service's retries, the member hears it is unavailable.
    shared.service = {
      suggest: () => Promise.reject(new SuggestionServiceError("busy", "Busy.")),
      withdraw: () => Promise.reject(new SuggestionServiceError("busy", "Busy.")),
    };
    try {
      expect(await refusal(suggestChange(caps, faqId, input(), { requestId: requestId() }))).toBe(
        "unavailable",
      );
      expect(await refusal(withdrawSuggestion(caps, id, { requestId: requestId() }))).toBe(
        "unavailable",
      );
    } finally {
      shared.service = service;
    }
  });

  it("list the viewer's own suggestions newest first, each in its state, never their words", async () => {
    const someone = await member();
    const caps = await capsOf(someone);
    const days = daysAgo;
    const send = async (faqId: string, at: Date) =>
      (
        await serviceAt(at).suggest(as(someone), faqId, input("My private reason"), {
          requestId: requestId(),
        })
      ).id;
    const readable = await faq();
    const expired = await send(await faq(), days(100));
    const rejectedGone = await send(await faq(), days(60));
    const rejected = await send(await faq(), days(50));
    const approved = await send(await faq(), days(40));
    const withdrawn = await send(await faq(), days(30));
    const decidedThenWithdrawn = await send(await faq(), days(20));
    const merged = await send(readable, days(10));
    const unreadable = await send(await faq(), days(5));
    const pending = await send(await faq(), days(1));

    await decide(rejected, "rejected");
    await collection(collections.faqSuggestionTexts).updateOne(
      { _id: rejected as never },
      { $set: { decisionNote: "Already covered." } },
    );
    await decide(rejectedGone, "rejected");
    await collection(collections.faqSuggestionTexts).deleteOne({ _id: rejectedGone as never });
    await decide(approved, "approved");
    await service.withdraw(as(someone), withdrawn, { requestId: requestId() });
    await service.withdraw(as(someone), decidedThenWithdrawn, { requestId: requestId() });
    await decide(decidedThenWithdrawn, "approved");
    const survivor = await faq();
    await collection(collections.faqs).updateOne(
      { _id: await oid(readable) },
      { $set: { status: "merged", mergedInto: await oid(survivor) } },
    );
    const outline = async (id: string) =>
      String((await byId(collections.faqSuggestions, id))?.faqId);
    await collection(collections.faqs).updateOne(
      { _id: await oid(await outline(unreadable)) },
      { $set: { audiences: ["managers"] } },
    );
    // Someone else's suggestion is never listed.
    await service.suggest(as(await member()), await faq(), input(), { requestId: requestId() });

    const list = await mySuggestions(caps);
    expect(list.map((row) => [row.id, row.state, row.decisionNote, row.noteGone])).toEqual([
      [pending, "pending", null, false],
      [unreadable, "pending", null, false],
      [merged, "pending", null, false],
      [decidedThenWithdrawn, "approved", null, false],
      [withdrawn, "withdrawn", null, false],
      [approved, "approved", null, false],
      [rejected, "rejected", "Already covered.", false],
      [rejectedGone, "rejected", null, true],
      [expired, "expired", null, false],
    ]);
    const titleOf = (id: string) => list.find((row) => row.id === id)?.faqTitle;
    const questionOf = async (id: string) =>
      (await collection(collections.faqs).findOne({ _id: await oid(id) }))?.question;
    expect(titleOf(merged)).toBe(await questionOf(survivor));
    expect(titleOf(unreadable)).toBeNull();
    // Nor which FAQ it was, once the viewer can no longer read it.
    expect(list.find((row) => row.id === unreadable)?.faqId).toBeNull();
    expect(list.find((row) => row.id === merged)?.faqId).toBe(readable);
    expect(titleOf(pending)).toBe(await questionOf(await outline(pending)));
    expect(JSON.stringify(list)).not.toContain("My private reason");
    // HR members don't suggest; one made before joining HR is still not listed to them.
    const before = new Date();
    await collection(collections.faqSuggestions).insertOne({
      _id: randomUUID() as never,
      faqId: await oid(await faq()),
      faqVersionNumber: 1,
      authUserId: hr.authUserId,
      personId: hr.person._id,
      attempt: 0,
      state: "pending",
      createdAt: before,
      expiresAt: new Date(before.getTime() + 90 * dayMs),
    });
    expect(await mySuggestions(await capsOf(hr))).toEqual([]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
