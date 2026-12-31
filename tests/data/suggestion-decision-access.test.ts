import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  approveSuggestion,
  freshSuggestionDecision,
  rejectSuggestion,
  SuggestionRefused,
} from "@/lib/data/access/suggestion-changes";
import { suggestionForDecision } from "@/lib/data/access/suggestions";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";
import {
  ContentServiceError,
  createContentService,
  type ContentService,
  type FaqInput,
} from "@/lib/data/internal/privileged/content-service";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import {
  createSuggestionService,
  type SuggestionService,
} from "@/lib/data/internal/privileged/suggestion-service";

import {
  addMember,
  addOrg,
  capsFor,
  factorIdFor,
  idFactory,
  sessionFor,
  useAppDatabase,
  type Org,
} from "./access/fixtures";
import { trustFactorsFor, type TestDatabase } from "./support";

// The access modules are server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));
// The wrappers reach the services through their factories, which read URLs this file has no
// password for; they get the services the file builds, over each service's own login.
const shared = vi.hoisted(() => ({
  content: undefined as unknown,
  suggestions: undefined as unknown,
}));
vi.mock("@/lib/data/internal/privileged/content-service", async (original) => ({
  ...(await original<object>()),
  contentService: () => shared.content,
}));
vi.mock("@/lib/data/internal/privileged/suggestion-service", async (original) => ({
  ...(await original<object>()),
  suggestionService: () => shared.suggestions,
}));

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
let hrCaps: Capabilities;

const as = (member: { authUserId: string }) => actingUser({ userId: member.authUserId });
const requestId = () => randomUUID();
const collection = (name: string) => root.collection<Document>(name);
const daysAgo = (n: number) => new Date(Date.now() - n * dayMs);
let sequence = 0;
const faqInput = (): FaqInput => ({
  question: `Decided on ${++sequence}?`,
  answer: `Answer ${sequence}.`,
  audiences: ["all"],
  phrasings: [],
  linkedSections: [],
});
const newFaq = () => content.createFaq(as(hr), faqInput(), { requestId: requestId() });
/** Each send is by a new member unless one is named, so no one reaches the daily limit. */
async function suggest(faqId: string, suggester?: Member, at?: Date) {
  const by = suggester ?? (await addMember(root, org));
  const service = at
    ? createSuggestionService({ client: suggestionsDb.client, database: db.name, now: () => at })
    : suggestions;
  const { id } = await service.suggest(
    as(by),
    faqId,
    { reason: "Missing the carry-over rule.", wording: "Carry over five days." },
    { requestId: requestId() },
  );
  return id;
}
/** A proof as requireHrAction issues one, `age` seconds old, in the registry it checks. */
const proofFor = (member: { authUserId: string }, age = 0) => {
  const proof = Object.freeze({
    authUserId: member.authUserId,
    at: Date.now() / 1000 - age,
    returnTo: "/admin/inbox",
  });
  const registry = Object.getOwnPropertyDescriptor(
    globalThis,
    Symbol.for("hr-operations-platform.fresh-proofs"),
  )?.value as WeakSet<object>;
  registry.add(proof);
  return proof as never;
};
async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
  const [result] = await Promise.allSettled([promise]);
  if (result.status === "fulfilled") return "ok";
  expect(result.reason).toBeInstanceOf(SuggestionRefused);
  return (result.reason as SuggestionRefused).code;
}

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const contentAdmin = await db.as("contentAdmin");
  suggestionsDb = await db.as("suggestions");
  content = createContentService({ client: contentAdmin.client, database: db.name });
  suggestions = createSuggestionService({ client: suggestionsDb.client, database: db.name });
  shared.content = content;
  shared.suggestions = suggestions;
  org = await addOrg(root);
  employee = await addMember(root, org);
  hr = await addMember(root, org, { role: "hr", permissions: [] });
  hrCaps = await capsFor(sessionFor(hr.authUserId));
}, 120_000);

afterAll(async () => {
  await db?.drop();
});

describe("deciding through the access functions", () => {
  it("needs HR with a recent code, and gives each refusal as its own code", async () => {
    expect(freshSuggestionDecision).toBe(300);
    const faq = await newFaq();
    const edit = (version = faq.version) => ({
      faqId: faq.faqId,
      version,
      faq: faqInput(),
      reason: "From a suggestion",
    });
    const id = await suggest(faq.faqId);
    const employeeCaps = await capsFor(sessionFor(employee.authUserId));
    await expect(
      rejectSuggestion(proofFor(hr, 301), hrCaps, id, "Covered", { requestId: requestId() }),
    ).rejects.toThrow(TypeError);
    await expect(
      approveSuggestion(proofFor(hr), employeeCaps, id, edit(), { requestId: requestId() }),
    ).rejects.toThrow(TypeError);
    expect(
      await refusal(
        rejectSuggestion(proofFor(employee), employeeCaps, id, "Covered", {
          requestId: requestId(),
        }),
      ),
    ).toBe("not_authorized");
    expect(
      (await collection(collections.faqSuggestions).findOne({ _id: id as never }))?.state,
    ).toBe("pending");

    await expect(
      approveSuggestion(proofFor(hr), hrCaps, id, edit(), { requestId: requestId() }),
    ).resolves.toMatchObject({ faqId: faq.faqId, version: 2 });
    expect(
      await refusal(rejectSuggestion(proofFor(hr), hrCaps, id, "Late", { requestId: requestId() })),
    ).toBe("suggestion_decided");
    const withdrawn = await suggest(faq.faqId, employee);
    await suggestions.withdraw(as(employee), withdrawn, { requestId: requestId() });
    expect(
      await refusal(
        rejectSuggestion(proofFor(hr), hrCaps, withdrawn, "Late", { requestId: requestId() }),
      ),
    ).toBe("suggestion_withdrawn");
    const expired = await suggest(faq.faqId, employee, daysAgo(91));
    expect(
      await refusal(
        rejectSuggestion(proofFor(hr), hrCaps, expired, "Late", { requestId: requestId() }),
      ),
    ).toBe("suggestion_expired");
    // The editor's version is stale: the FAQ changed since it was opened.
    const stale = await suggest(faq.faqId, await addMember(root, org));
    expect(
      await refusal(
        approveSuggestion(proofFor(hr), hrCaps, stale, edit(1), { requestId: requestId() }),
      ),
    ).toBe("conflict");

    // Still busy after the service's retries, HR hears it is unavailable.
    shared.content = {
      rejectSuggestion: () => Promise.reject(new ContentServiceError("busy", "Busy.")),
    };
    try {
      expect(
        await refusal(
          rejectSuggestion(proofFor(hr), hrCaps, stale, "Busy", { requestId: requestId() }),
        ),
      ).toBe("unavailable");
    } finally {
      shared.content = content;
    }
  });

  it("refuses an HR member their own suggestion, made before they joined HR", async () => {
    const faq = await newFaq();
    const joiner = await addMember(root, org);
    const id = await suggest(faq.faqId, joiner);
    await collection(collections.memberships).updateOne(
      { _id: joiner.authUserId as never },
      { $set: { role: "hr", permissions: [] } },
    );
    await trustFactorsFor(root, joiner.authUserId, [factorIdFor(joiner.authUserId)]);
    const joinerCaps = await capsFor(sessionFor(joiner.authUserId));
    expect(
      await refusal(
        rejectSuggestion(proofFor(joiner), joinerCaps, id, "Mine", { requestId: requestId() }),
      ),
    ).toBe("self_change");
  });
});

describe("one suggestion as HR reads it", () => {
  it("gives HR the outline, the suggester, the FAQ now and the words; nobody else anything", async () => {
    const faq = await newFaq();
    const id = await suggest(faq.faqId, employee);
    const read = await suggestionForDecision(hrCaps, id);
    expect(read).toEqual({
      id,
      faqId: faq.faqId,
      faqVersionNumber: 1,
      state: "pending",
      createdAt: expect.any(Date),
      expiresAt: expect.any(Date),
      suggester: {
        personId: String(employee.person._id),
        name: { given: employee.person.name.given, family: employee.person.name.family },
      },
      faq: {
        id: faq.faqId,
        question: expect.any(String),
        answer: expect.any(String),
        number: 1,
        version: 1,
      },
      text: {
        reason: "Missing the carry-over rule.",
        wording: "Carry over five days.",
        decisionNote: null,
      },
      textHidden: null,
    });
    expect(
      await suggestionForDecision(await capsFor(sessionFor(employee.authUserId)), id),
    ).toBeNull();
    for (const bad of [randomUUID(), "not-a-uuid", { $ne: "" }]) {
      expect(await suggestionForDecision(hrCaps, bad as never)).toBeNull();
    }
  });

  it("sets the FAQ's content version beside the one suggested on, not its save counter", async () => {
    const newId = await idFactory(root);
    const faq = await newFaq();
    const id = await suggest(faq.faqId, employee);
    // Marked for review after the suggestion was sent, as a policy publish marks it: the save
    // counter moves and the content does not.
    await collection(collections.faqs).updateOne(
      { $expr: { $eq: [{ $toString: "$_id" }, faq.faqId] } },
      {
        $set: {
          status: "needs_review",
          review: {
            staleSections: [{ policyId: newId(), sectionId: "0123456789abcdef" }],
            policyVersionId: newId(),
            flaggedAt: new Date(),
          },
        },
        $inc: { version: 1 },
      },
    );
    expect(await suggestionForDecision(hrCaps, id)).toMatchObject({
      faqVersionNumber: 1,
      faq: { id: faq.faqId, number: 1, version: 2 },
    });
    // Edited: the content moves on, and the page can say the FAQ changed since.
    await content.editFaq(as(hr), faq.faqId, 2, faqInput(), {
      reason: "Rewritten",
      requestId: requestId(),
    });
    expect(await suggestionForDecision(hrCaps, id)).toMatchObject({
      faqVersionNumber: 1,
      faq: { number: 2, version: 3 },
    });
  });

  it("follows a merge to the surviving FAQ, and says when the words or the name are gone", async () => {
    const merged = await newFaq();
    const survivor = await newFaq();
    const suggester = await addMember(root, org);
    const id = await suggest(merged.faqId, suggester);
    await content.mergeFaq(as(hr), merged.faqId, merged.version, survivor.faqId, survivor.version, {
      reason: "Same topic",
      requestId: requestId(),
    });
    await suggestions.withdraw(as(suggester), id, { requestId: requestId() });
    await collection(collections.faqSuggestionTexts).deleteOne({ _id: id as never });
    await collection(collections.people).updateOne(
      { _id: suggester.person._id },
      {
        $set: { employmentStatus: "terminated", leftOn: daysAgo(30), anonymisedAt: new Date() },
        $unset: { name: "", workEmail: "" },
      },
    );
    expect(await suggestionForDecision(hrCaps, id)).toMatchObject({
      faqId: merged.faqId,
      faq: { id: survivor.faqId },
      state: "withdrawn",
      suggester: { personId: String(suggester.person._id), name: null },
      text: null,
    });
    const expired = await suggest(survivor.faqId, employee, daysAgo(91));
    expect(await suggestionForDecision(hrCaps, expired)).toMatchObject({ state: "expired" });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
