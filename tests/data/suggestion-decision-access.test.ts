import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  approveSuggestion,
  freshSuggestionDecision,
  rejectSuggestion,
  SuggestionRefused,
} from "@/lib/data/access/suggestion-changes";
import { openSuggestion, suggestionHiddenLine } from "@/lib/data/access/suggestions";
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
import { accessLogRole } from "@/lib/data/internal/security/roles";
import { userNames } from "@/lib/data/internal/setup";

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
const entriesFor = (id: string) => collection(collections.accessEvents).find({ ref: id }).toArray();
async function withRecordingDown<T>(work: () => Promise<T>): Promise<T> {
  const role = [{ role: accessLogRole.name, db: db.name }];
  await root.command({ revokeRolesFromUser: userNames.accessLog, roles: role });
  try {
    return await work();
  } finally {
    await root.command({ grantRolesToUser: userNames.accessLog, roles: role });
  }
}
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

describe("the access log on a suggestion's words", () => {
  it("records each opening about the sender, and nothing for a viewer who may not see it", async () => {
    const faq = await newFaq();
    const sender = await addMember(root, org);
    const id = await suggest(faq.faqId, sender);
    await openSuggestion(hrCaps, id);
    await openSuggestion(hrCaps, id);
    const entries = await entriesFor(id);
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry).toMatchObject({
        what: "suggestion",
        subjectPersonId: sender.person._id,
        viewer: { personId: hr.person._id, authUserId: hr.authUserId, role: "hr" },
      });
    }
    expect(new Set(entries.map((entry) => entry.requestId)).size).toBe(2);
    expect(await openSuggestion(await capsFor(sessionFor(employee.authUserId)), id)).toBeNull();
    expect(await openSuggestion(hrCaps, randomUUID())).toBeNull();
    expect(await entriesFor(id)).toHaveLength(2);
  });

  it("withholds the words and HR's note while the opening can't be recorded", async () => {
    const faq = await newFaq();
    const sender = await addMember(root, org);
    const id = await suggest(faq.faqId, sender);
    await rejectSuggestion(proofFor(hr), hrCaps, id, "Covered by the leave policy.", {
      requestId: requestId(),
    });
    expect((await openSuggestion(hrCaps, id))?.text?.decisionNote).toBe(
      "Covered by the leave policy.",
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const opened = await withRecordingDown(() => openSuggestion(hrCaps, id));
      expect(opened).toMatchObject({
        id,
        state: "rejected",
        suggester: { personId: String(sender.person._id) },
        faq: { id: faq.faqId },
        text: null,
        textHidden: "recording_down",
      });
      expect(JSON.stringify(opened)).not.toMatch(/carry|Covered/i);
      expect(logged.mock.calls).toEqual([[suggestionHiddenLine, "MongoServerError"]]);
    } finally {
      logged.mockRestore();
    }
  });

  it("records a decision's read under its request id first, and refuses one it can't record", async () => {
    const faq = await newFaq();
    const edit = {
      faqId: faq.faqId,
      version: faq.version,
      faq: faqInput(),
      reason: "From a suggestion",
    };
    const id = await suggest(faq.faqId);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const decide of [
        () => approveSuggestion(proofFor(hr), hrCaps, id, edit, { requestId: requestId() }),
        () => rejectSuggestion(proofFor(hr), hrCaps, id, "Covered", { requestId: requestId() }),
      ]) {
        expect(await withRecordingDown(() => refusal(decide()))).toBe("answers_hidden");
      }
    } finally {
      logged.mockRestore();
    }
    // Nothing was decided or written.
    expect(
      (await collection(collections.faqSuggestions).findOne({ _id: id as never }))?.state,
    ).toBe("pending");
    const faqs = await collection(collections.faqs)
      .find({}, { projection: { version: 1 } })
      .toArray();
    expect(faqs.find((row) => String(row._id) === faq.faqId)?.version).toBe(faq.version);
    expect(await entriesFor(id)).toHaveLength(0);

    const decisionId = requestId();
    await rejectSuggestion(proofFor(hr), hrCaps, id, "Covered", { requestId: decisionId });
    expect((await entriesFor(id)).map((entry) => entry.requestId)).toEqual([decisionId]);
  });

  it("shows a withdrawn suggestion without its words or sender's name, and records nothing", async () => {
    const faq = await newFaq();
    const sender = await addMember(root, org);
    const id = await suggest(faq.faqId, sender);
    expect((await openSuggestion(hrCaps, id))?.text).not.toBeNull();
    expect(await entriesFor(id)).toHaveLength(1);
    // Withdrawn before the next read: the words are hidden from it.
    await suggestions.withdraw(as(sender), id, { requestId: requestId() });
    const opened = await openSuggestion(hrCaps, id);
    expect(opened).toMatchObject({
      id,
      state: "withdrawn",
      faq: { id: faq.faqId },
      suggester: null,
      text: null,
      textHidden: null,
    });
    // Neither the words nor who sent them: no person id anywhere.
    expect(JSON.stringify(opened)).not.toMatch(/carry|over five/i);
    expect(JSON.stringify(opened)).not.toContain(String(sender.person._id));
    expect(
      await refusal(rejectSuggestion(proofFor(hr), hrCaps, id, "No", { requestId: requestId() })),
    ).toBe("suggestion_withdrawn");
    expect(await entriesFor(id)).toHaveLength(1);
  });

  it("lets a decision that stands win over a withdrawal, with the decided words", async () => {
    const faq = await newFaq();
    const sender = await addMember(root, org);
    const id = await suggest(faq.faqId, sender);
    await rejectSuggestion(proofFor(hr), hrCaps, id, "Covered already.", {
      requestId: requestId(),
    });
    // A withdrawal committed alongside, as a race can leave one.
    await collection(collections.faqSuggestionWithdrawals).insertOne({
      _id: id as never,
      authUserId: sender.authUserId,
      at: new Date(),
    });
    const opened = await openSuggestion(hrCaps, id);
    expect(opened).toMatchObject({
      state: "rejected",
      text: { reason: "Missing the carry-over rule.", decisionNote: "Covered already." },
      textHidden: null,
    });
    expect(opened?.suggester?.name).not.toBeNull();
    // The decision's read and this opening, each recorded.
    expect(await entriesFor(id)).toHaveLength(2);
  });

  it("records nothing for a decision its viewer may not see", async () => {
    const faq = await newFaq();
    const id = await suggest(faq.faqId);
    const employeeCaps = await capsFor(sessionFor(employee.authUserId));
    expect(
      await refusal(
        rejectSuggestion(proofFor(employee), employeeCaps, id, "No", { requestId: requestId() }),
      ),
    ).toBe("not_authorized");
    const unknown = randomUUID();
    expect(
      await refusal(
        rejectSuggestion(proofFor(hr), hrCaps, unknown, "No", { requestId: requestId() }),
      ),
    ).toBe("not_found");
    expect(await entriesFor(id)).toHaveLength(0);
    expect(await entriesFor(unknown)).toHaveLength(0);
  });
});

describe("one suggestion as HR reads it", () => {
  it("gives HR the outline, the suggester, the FAQ now and the words; nobody else anything", async () => {
    const faq = await newFaq();
    const id = await suggest(faq.faqId, employee);
    const read = await openSuggestion(hrCaps, id);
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
    expect(await openSuggestion(await capsFor(sessionFor(employee.authUserId)), id)).toBeNull();
    for (const bad of [randomUUID(), "not-a-uuid", { $ne: "" }]) {
      expect(await openSuggestion(hrCaps, bad as never)).toBeNull();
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
    expect(await openSuggestion(hrCaps, id)).toMatchObject({
      faqVersionNumber: 1,
      faq: { id: faq.faqId, number: 1, version: 2 },
    });
    // Edited: the content moves on, and the page can say the FAQ changed since.
    await content.editFaq(as(hr), faq.faqId, 2, faqInput(), {
      reason: "Rewritten",
      requestId: requestId(),
    });
    expect(await openSuggestion(hrCaps, id)).toMatchObject({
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
    await collection(collections.faqSuggestionTexts).deleteOne({ _id: id as never });
    await collection(collections.people).updateOne(
      { _id: suggester.person._id },
      {
        $set: { employmentStatus: "terminated", leftOn: daysAgo(30), anonymisedAt: new Date() },
        $unset: { name: "", workEmail: "" },
      },
    );
    expect(await openSuggestion(hrCaps, id)).toMatchObject({
      faqId: merged.faqId,
      faq: { id: survivor.faqId },
      state: "pending",
      suggester: { personId: String(suggester.person._id), name: null },
      text: null,
      textHidden: null,
    });
    const expired = await suggest(survivor.faqId, employee, daysAgo(91));
    expect(await openSuggestion(hrCaps, expired)).toMatchObject({ state: "expired" });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
