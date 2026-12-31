import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import {
  countKeyOf,
  createSuggestionService,
  suggestionsUser,
  type SuggestionService,
} from "@/lib/data/internal/privileged/suggestion-service";
import { userNames } from "@/lib/data/internal/setup";

import { addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import type { TestDatabase } from "./support";

// The audience rule is server-only; outside Next.js the marker would throw.
vi.mock("server-only", () => ({}));

const dayMs = 86_400_000;
type Member = { authUserId: string; person: Document };

let db: TestDatabase;
let root: Db;
let org: Org;
let suggestionsDb: Db;
let service: SuggestionService;
let employee: Member;
let manager: Member;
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
  org = await addOrg(root);
  employee = await member();
  manager = await member("manager");
  hr = await member("hr");
}, 120_000);

afterAll(async () => {
  await db?.drop();
});

describe("the suggestion service's login", () => {
  it("is the user setup creates, and refuses any other login", async () => {
    expect(suggestionsUser).toBe(userNames.suggestions);
    const questions = await db.as("questions");
    expect(() => createSuggestionService({ client: questions.client, database: db.name })).toThrow(
      "suggestion user",
    );
  });
});

describe("suggesting a change", () => {
  it("writes the outline, the words apart and an audit event without them, in one step", async () => {
    const faqId = await faq(["all"], 3);
    const { id } = await service.suggest(
      as(employee),
      faqId,
      input("Line one\r\nline two  ", "  New wording  "),
      { requestId: "suggest-1" },
    );
    const outline = await byId(collections.faqSuggestions, id);
    expect(outline).toMatchObject({
      faqVersionNumber: 3,
      authUserId: employee.authUserId,
      personId: employee.person._id,
      attempt: 0,
      state: "pending",
    });
    expect(String(outline?.faqId)).toBe(faqId);
    expect(outline?.expiresAt.getTime() - outline?.createdAt.getTime()).toBe(90 * dayMs);
    expect(await byId(collections.faqSuggestionTexts, id)).toMatchObject({
      reason: "Line one\nline two",
      wording: "New wording",
      decisionNote: null,
      expiresAt: outline?.expiresAt,
    });
    const events = await collection(collections.auditEvents).find({ "target.id": id }).toArray();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor: { kind: "person", authUserId: employee.authUserId, role: "employee" },
      action: "suggestions.submitted",
      target: { type: "faq_suggestion", id },
      before: null,
      after: { state: "pending", faqVersionNumber: 3 },
      requestId: "suggest-1",
    });
    expect(JSON.stringify(events[0])).not.toMatch(/Line one|New wording/);
  });

  it("lets a manager suggest, and refuses HR and a member who is no longer active", async () => {
    const faqId = await faq(["all"]);
    await expect(
      service.suggest(as(manager), faqId, input(), { requestId: requestId() }),
    ).resolves.toMatchObject({ id: expect.any(String) });
    expect(await refusal(service.suggest(as(hr), faqId, input(), { requestId: requestId() }))).toBe(
      "not_authorized",
    );
    const disabled = await member();
    await collection(collections.memberships).updateOne(
      { _id: disabled.authUserId as never },
      { $set: { status: "disabled" } },
    );
    const leaver = await member("employee", { employmentStatus: "terminated" });
    for (const gone of [disabled, leaver]) {
      expect(
        await refusal(service.suggest(as(gone), faqId, input(), { requestId: requestId() })),
      ).toBe("not_authorized");
    }
  });

  it("finds no FAQ outside the member's audiences, merged or missing, and refuses a malformed id", async () => {
    const someone = await member();
    const managers = await faq(["managers"]);
    const elsewhere = await faq([String(org.newId())]);
    const merged = await faq(["all"]);
    await collection(collections.faqs).updateOne(
      { _id: await oid(merged) },
      { $set: { status: "merged", mergedInto: await oid(await faq(["all"])) } },
    );
    for (const faqId of [managers, elsewhere, merged, String(org.newId())]) {
      expect(
        await refusal(service.suggest(as(someone), faqId, input(), { requestId: requestId() })),
      ).toBe("not_found");
    }
    // The managers' FAQ is a manager's to suggest on.
    await expect(
      service.suggest(as(await member("manager")), managers, input(), { requestId: requestId() }),
    ).resolves.toBeDefined();
    for (const faqId of ["not-an-id", { $ne: "" }, "A".repeat(24)]) {
      expect(
        await refusal(
          service.suggest(as(someone), faqId as never, input(), { requestId: requestId() }),
        ),
      ).toBe("invalid_input");
    }
    expect(
      await collection(collections.faqSuggestions).countDocuments({
        authUserId: someone.authUserId,
      }),
    ).toBe(0);
  });

  it("takes a reason of 1 to 1,000 characters and wording up to 2,000, null when blank, by the text rule", async () => {
    const someone = await member();
    const faqId = await faq();
    for (const bad of [
      input("   "),
      input("x".repeat(1001)),
      input("Fine reason", "y".repeat(2001)),
      input("Has <b>markup</b>"),
      input("Fine reason", "hidden\u200bcharacter"),
      { reason: 5, wording: null },
      { wording: null },
    ]) {
      expect(
        await refusal(
          service.suggest(as(someone), faqId, bad as never, { requestId: requestId() }),
        ),
      ).toBe("invalid_input");
    }
    expect(await refusal(service.suggest(as(someone), faqId, input(), { requestId: "" }))).toBe(
      "invalid_input",
    );
    const { id } = await service.suggest(as(someone), faqId, input("x".repeat(1000), "  \n "), {
      requestId: requestId(),
    });
    expect(await byId(collections.faqSuggestionTexts, id)).toMatchObject({ wording: null });
  });
});

describe("one waiting suggestion per person per FAQ", () => {
  it("refuses a second while one waits, and takes the next attempt after a withdrawal, an expiry and a decision", async () => {
    const someone = await member();
    const faqId = await faq();
    const send = (at = new Date()) =>
      serviceAt(at).suggest(as(someone), faqId, input(), { requestId: requestId() });
    const first = await send(daysAgo(200));
    expect(await refusal(send(daysAgo(200)))).toBe("already_waiting");
    await serviceAt(daysAgo(199)).withdraw(as(someone), first.id, { requestId: requestId() });
    const second = await send(daysAgo(198));
    // Past its 90 days, a waiting suggestion no longer waits.
    expect(await refusal(send(daysAgo(109)))).toBe("already_waiting");
    const third = await send(daysAgo(100));
    const fourth = await send();
    expect(await refusal(send())).toBe("already_waiting");
    // Another member's suggestion for the same FAQ is theirs alone.
    await expect(
      service.suggest(as(await member()), faqId, input(), { requestId: requestId() }),
    ).resolves.toBeDefined();
    await decide(fourth.id, "rejected");
    const fifth = await send();
    const attempts = await Promise.all(
      [first, second, third, fourth, fifth].map(
        async ({ id }) => (await byId(collections.faqSuggestions, id))?.attempt,
      ),
    );
    expect(attempts).toEqual([0, 1, 2, 3, 4]);
  });

  it("lets only one of ten made at once stand; the rest hear it is already waiting", async () => {
    const someone = await member();
    const faqId = await faq();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        service.suggest(as(someone), faqId, input(), { requestId: requestId() }),
      ),
    );
    expect(results.map(codeOf).sort()).toEqual(["ok", ...Array(9).fill("already_waiting")].sort());
    expect(
      await collection(collections.faqSuggestions).countDocuments({
        authUserId: someone.authUserId,
      }),
    ).toBe(1);
    expect(
      await collection(collections.auditEvents).countDocuments({
        "actor.authUserId": someone.authUserId,
        action: "suggestions.submitted",
      }),
    ).toBe(1);
  });
});

describe("the limits", () => {
  it("refuses a sixth suggestion in a UTC day and takes it the next day", async () => {
    const someone = await member();
    // An hour into yesterday (UTC); the next day starts at today's midnight, never in the future.
    const today = new Date(Math.floor(Date.now() / dayMs) * dayMs);
    const day = new Date(today.getTime() - dayMs + 3_600_000);
    for (let n = 0; n < 5; n++) {
      await serviceAt(day).suggest(as(someone), await faq(), input(), { requestId: requestId() });
    }
    const sixth = await faq();
    expect(
      await refusal(
        serviceAt(day).suggest(as(someone), sixth, input(), { requestId: requestId() }),
      ),
    ).toBe("daily_limit");
    await expect(
      serviceAt(today).suggest(as(someone), sixth, input(), {
        requestId: requestId(),
      }),
    ).resolves.toBeDefined();
  });

  it("refuses an eleventh waiting suggestion, and takes it once one is withdrawn", async () => {
    const someone = await member();
    const made: string[] = [];
    for (let n = 0; n < 10; n++) {
      // Five two days ago and five yesterday, within each day's limit.
      const at = daysAgo(2 - Math.floor(n / 5));
      made.push(
        (await serviceAt(at).suggest(as(someone), await faq(), input(), { requestId: requestId() }))
          .id,
      );
    }
    const later = service;
    const eleventh = await faq();
    expect(
      await refusal(later.suggest(as(someone), eleventh, input(), { requestId: requestId() })),
    ).toBe("waiting_limit");
    await later.withdraw(as(someone), made[0], { requestId: requestId() });
    await expect(
      later.suggest(as(someone), eleventh, input(), { requestId: requestId() }),
    ).resolves.toBeDefined();
  });
});

describe("the limits under concurrent sends", () => {
  const rounds = 20;
  const today = () => new Date(Math.floor(Date.now() / dayMs) * dayMs);
  const countOf = async (someone: Member, day: Date) =>
    (
      await collection(collections.suggestionCounts).findOne({
        _id: countKeyOf(someone.authUserId, day) as never,
      })
    )?.count ?? 0;
  const outlinesOf = (someone: Member) =>
    collection(collections.faqSuggestions).countDocuments({ authUserId: someone.authUserId });
  const tally = (results: PromiseSettledResult<unknown>[]) =>
    results.map(codeOf).reduce<Record<string, number>>((counts, code = "unknown") => {
      counts[code] = (counts[code] ?? 0) + 1;
      return counts;
    }, {});

  it("lets exactly five of twelve sends at once stand on one day; the rest hear the daily limit", async () => {
    for (let round = 0; round < rounds; round++) {
      const someone = await member();
      const faqIds = await Promise.all(Array.from({ length: 12 }, () => faq()));
      const results = await Promise.allSettled(
        faqIds.map((faqId) =>
          service.suggest(as(someone), faqId, input(), { requestId: requestId() }),
        ),
      );
      expect(tally(results), `round ${round}`).toEqual({ ok: 5, daily_limit: 7 });
      expect(await countOf(someone, today())).toBe(5);
      expect(await outlinesOf(someone)).toBe(5);
      expect(
        await collection(collections.auditEvents).countDocuments({
          "actor.authUserId": someone.authUserId,
          action: "suggestions.submitted",
        }),
      ).toBe(5);
    }
  });

  it("lets one of three sends at once be the tenth waiting, and none be the eleventh", async () => {
    for (let round = 0; round < rounds; round++) {
      const someone = await member();
      // Nine waiting from earlier days, within each day's limit.
      for (let n = 0; n < 9; n++) {
        await serviceAt(daysAgo(n < 5 ? 2 : 1)).suggest(as(someone), await faq(), input(), {
          requestId: requestId(),
        });
      }
      const send = async () =>
        Promise.allSettled(
          (await Promise.all([faq(), faq(), faq()])).map((faqId) =>
            service.suggest(as(someone), faqId, input(), { requestId: requestId() }),
          ),
        );
      expect(tally(await send()), `round ${round}`).toEqual({ ok: 1, waiting_limit: 2 });
      expect(tally(await send()), `round ${round}`).toEqual({ waiting_limit: 3 });
      expect(await outlinesOf(someone)).toBe(10);
    }
  });

  it("counts two sends either side of midnight on two days, and still lets one stand per FAQ", async () => {
    const midnight = today();
    const lateYesterday = serviceAt(new Date(midnight.getTime() - 100));
    const earlyToday = serviceAt(new Date(midnight.getTime() + 100));
    for (let round = 0; round < rounds; round++) {
      const someone = await member();
      const results = await Promise.allSettled([
        lateYesterday.suggest(as(someone), await faq(), input(), { requestId: requestId() }),
        earlyToday.suggest(as(someone), await faq(), input(), { requestId: requestId() }),
      ]);
      expect(tally(results), `round ${round}`).toEqual({ ok: 2 });
      expect(await countOf(someone, new Date(midnight.getTime() - dayMs))).toBe(1);
      expect(await countOf(someone, midnight)).toBe(1);

      const other = await member();
      const faqId = await faq();
      const same = await Promise.allSettled([
        lateYesterday.suggest(as(other), faqId, input(), { requestId: requestId() }),
        earlyToday.suggest(as(other), faqId, input(), { requestId: requestId() }),
      ]);
      expect(tally(same), `round ${round}`).toEqual({ ok: 1, already_waiting: 1 });
      expect(await outlinesOf(other)).toBe(1);
    }
  });

  it("lets one of two withdrawals at once stand; the other hears it is no longer waiting", async () => {
    for (let round = 0; round < rounds; round++) {
      const someone = await member();
      const { id } = await service.suggest(as(someone), await faq(), input(), {
        requestId: requestId(),
      });
      const results = await Promise.allSettled([
        service.withdraw(as(someone), id, { requestId: requestId() }),
        service.withdraw(as(someone), id, { requestId: requestId() }),
      ]);
      expect(tally(results), `round ${round}`).toEqual({ ok: 1, not_pending: 1 });
      expect(
        await collection(collections.faqSuggestionWithdrawals).countDocuments({ _id: id as never }),
      ).toBe(1);
      expect(
        await collection(collections.auditEvents).countDocuments({
          "target.id": id,
          action: "suggestions.withdrawn",
        }),
      ).toBe(1);
    }
  });
});

describe("withdrawing a suggestion", () => {
  it("records the withdrawal and its audit event once, and refuses it again", async () => {
    const someone = await member();
    const { id } = await service.suggest(as(someone), await faq(), input(), {
      requestId: requestId(),
    });
    await service.withdraw(as(someone), id, { requestId: "withdraw-1" });
    expect(await byId(collections.faqSuggestionWithdrawals, id)).toMatchObject({
      authUserId: someone.authUserId,
    });
    expect(
      await collection(collections.auditEvents).findOne({
        "target.id": id,
        action: "suggestions.withdrawn",
      }),
    ).toMatchObject({
      actor: { authUserId: someone.authUserId, role: "employee" },
      before: { state: "pending" },
      after: { state: "withdrawn" },
      requestId: "withdraw-1",
    });
    expect(await refusal(service.withdraw(as(someone), id, { requestId: requestId() }))).toBe(
      "not_pending",
    );
  });

  it("finds no one else's suggestion, and refuses a decided, expired or malformed one", async () => {
    const someone = await member();
    const send = async () =>
      (await service.suggest(as(someone), await faq(), input(), { requestId: requestId() })).id;
    const theirs = await send();
    expect(await refusal(service.withdraw(as(employee), theirs, { requestId: requestId() }))).toBe(
      "not_found",
    );
    const decided = await send();
    await decide(decided, "approved");
    const expired = (
      await serviceAt(daysAgo(91)).suggest(as(someone), await faq(), input(), {
        requestId: requestId(),
      })
    ).id;
    const late = service;
    expect(await refusal(service.withdraw(as(someone), decided, { requestId: requestId() }))).toBe(
      "not_pending",
    );
    expect(await refusal(late.withdraw(as(someone), expired, { requestId: requestId() }))).toBe(
      "not_pending",
    );
    for (const id of ["not-a-uuid", { $ne: "" }]) {
      expect(
        await refusal(service.withdraw(as(someone), id as never, { requestId: requestId() })),
      ).toBe("invalid_input");
    }
    expect(
      await collection(collections.faqSuggestionWithdrawals).countDocuments({
        authUserId: { $in: [someone.authUserId, employee.authUserId] },
      }),
    ).toBe(0);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
