import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import {
  createRequestService,
  firstSteps,
  RequestServiceError,
  topOfOrganisationNote,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";
import type { FormDefinition } from "@/lib/forms/fields";
import { addressChange, leaveRequest } from "@/lib/forms/samples";

import { addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * Submitting a draft on the real server: one request per draft however often it is sent, every
 * part written in one transaction with its audit event and outbox events, a daily cap, and the
 * manager step skipped only for someone with no manager at all.
 */

let db: TestDatabase;
let root: Db;
let requestsDb: Db;
let org: Org;
let boss: { authUserId: string; person: Document };

const start = new Date("2027-03-01T09:00:00Z");

let ObjectIdClass: new (hex: string) => unknown;
const idOf = (hex: string) => new ObjectIdClass(hex);

function serviceAt(
  clock: { at: Date },
  extra: Partial<Parameters<typeof createRequestService>[0]> = {},
): RequestService {
  return createRequestService({
    client: requestsDb.client,
    database: db.name,
    now: () => clock.at,
    ...extra,
  });
}

const as = (member: { authUserId: string }) => actingUser({ userId: member.authUserId });

type Published = { formId: string; versionId: string };

/** Writes a form and its first version as the publisher would. */
async function publish(
  audiences: readonly string[] = ["all"],
  definition: FormDefinition = leaveRequest,
): Promise<Published> {
  const formId = org.newId();
  const versionId = org.newId();
  await root.collection(collections.formVersions).insertOne({
    _id: versionId,
    formId,
    number: 1,
    title: definition.title,
    description: definition.description,
    audiences: [...audiences],
    chain: [...definition.chain],
    fields: structuredClone(definition.fields),
    publishedAt: start,
  } as Document);
  await root.collection(collections.forms).insertOne({
    _id: formId,
    slug: `form-${String(formId)}`,
    status: "active",
    current: { versionId, number: 1 },
    createdAt: start,
    updatedAt: start,
  } as Document);
  return { formId: String(formId), versionId: String(versionId) };
}

/** Publishes a second version and makes it current. */
async function republish(form: Published): Promise<string> {
  const versionId = org.newId();
  const first = await root
    .collection(collections.formVersions)
    .findOne({ _id: idOf(form.versionId) } as Document);
  await root
    .collection(collections.formVersions)
    .insertOne({ ...first, _id: versionId, number: 2 } as Document);
  await root.collection(collections.forms).updateOne({ _id: idOf(form.formId) } as Document, {
    $set: { current: { versionId, number: 2 } },
  });
  return String(versionId);
}

/** An employee who reports to the boss, so a manager-first form waits for the manager. */
const addReport = (membership: Document = {}, person: Document = {}) =>
  addMember(root, org, membership, { managerId: boss.person._id, ...person });

const complete = { leaveType: "annual", dates: { start: "2027-03-10", end: "2027-03-12" } };

/** Saves the member's draft and returns what the page would submit with. */
async function draftFor(
  service: RequestService,
  member: { authUserId: string },
  form: Published,
  values: unknown = complete,
) {
  await service.saveDraft(as(member), {
    ...form,
    formVersionId: form.versionId,
    values,
    version: null,
  });
  const draft = await root
    .collection<Document>(collections.requestDrafts)
    .findOne({ ownerId: member.authUserId, formId: idOf(form.formId) });
  return {
    formId: form.formId,
    submitKey: String(draft!.submitKey),
    version: Number(draft!.version),
  };
}

const http = { requestId: "req-1" };

const countIn = (name: string, filter: Document) =>
  root.collection(name).countDocuments(filter as Document);

/** Everything a member's submits wrote, by collection. */
async function writtenBy(member: { authUserId: string }) {
  const requests = await root
    .collection<Document>(collections.requests)
    .find({ requesterId: member.authUserId })
    .toArray();
  const ids = requests.map((request) => request._id);
  return {
    requests: requests.length,
    records: await countIn(collections.requestRecords, { requesterId: member.authUserId }),
    answers: await countIn(collections.requestAnswers, { _id: { $in: ids } }),
    audits: await countIn(collections.auditEvents, {
      action: "requests.submitted",
      "target.id": { $in: ids },
    }),
    events: await countIn(collections.requestEvents, { requestRef: { $in: ids } }),
  };
}

const nothing = { requests: 0, records: 0, answers: 0, audits: 0, events: 0 };
const one = { requests: 1, records: 1, answers: 1, audits: 1, events: 1 };

/** The member's submit count for the UTC day of `at`, as the service keys it; 0 when none. */
async function submitCount(member: { authUserId: string }, at: Date) {
  const day = at.toISOString().slice(0, 10);
  const key = createHash("sha256").update(`${member.authUserId}:submit:${day}`).digest("hex");
  const row = await root
    .collection<Document>(collections.dailyCounts)
    .findOne({ _id: key } as never);
  return Number(row?.count ?? 0);
}

async function guardVersions() {
  const guards = await root.collection<Document>(collections.orgGuards).find({}).toArray();
  return Object.fromEntries(guards.map((guard) => [String(guard._id), Number(guard.version)]));
}

async function refused(work: Promise<unknown>, code: RequestServiceError["code"]) {
  const error = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(RequestServiceError);
  expect((error as RequestServiceError).code).toBe(code);
  return error as RequestServiceError;
}

const codeOf = (result: PromiseSettledResult<unknown>) =>
  result.status === "fulfilled" ? "ok" : (result.reason as RequestServiceError).code;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  requestsDb = await db.as("requests");
  org = await addOrg(root);
  ObjectIdClass = (org.newId() as object).constructor as new (hex: string) => unknown;
  boss = await addMember(root, org, { role: "manager" });
}, 180_000);

afterAll(async () => {
  await db?.drop();
});

describe("submitting a draft", () => {
  it("writes the request, its record, answers, audit event and outbox event, and removes the draft", async () => {
    const service = serviceAt({ at: start });
    const member = await addReport();
    const form = await publish();
    const before = await guardVersions();
    const { requestId } = await service.submit(as(member), await draftFor(service, member, form), {
      requestId: "req-submit",
    });

    const request = await root
      .collection<Document>(collections.requests)
      .findOne({ _id: requestId as never });
    expect(request).toMatchObject({
      formId: idOf(form.formId),
      formVersionId: idOf(form.versionId),
      chain: ["manager", "hr"],
      requesterId: member.authUserId,
      requesterPersonId: member.person._id,
      state: "pending",
      step: 0,
      currentKind: "manager",
      steps: [
        { kind: "manager", state: "pending" },
        { kind: "hr", state: "waiting" },
      ],
      version: 1,
      submittedAt: start,
    });
    expect(request).not.toHaveProperty("finalAt");
    expect(
      await root
        .collection<Document>(collections.requestRecords)
        .findOne({ _id: requestId as never }),
    ).toMatchObject({ formNumber: 1, requesterPersonId: member.person._id, submittedAt: start });
    expect(
      await root
        .collection<Document>(collections.requestAnswers)
        .findOne({ _id: requestId as never }),
    ).toEqual({ _id: requestId, values: complete });

    // The audit event and the outbox event carry ids, kinds and times: never an answer.
    const audit = await root
      .collection<Document>(collections.auditEvents)
      .findOne({ action: "requests.submitted", "target.id": requestId });
    expect(audit).toMatchObject({
      actor: {
        kind: "person",
        personId: member.person._id,
        authUserId: member.authUserId,
        role: "employee",
      },
      target: { type: "request", id: requestId },
      before: null,
      after: { state: "pending", step: 0, stepKind: "manager" },
      requestId: "req-submit",
    });
    expect(JSON.stringify(audit)).not.toContain("annual");
    const events = await root
      .collection<Document>(collections.requestEvents)
      .find({ requestRef: requestId })
      .toArray();
    expect(events.map(({ _id, ...rest }) => (void _id, rest))).toEqual([
      { requestRef: requestId, kind: "submitted", at: start },
    ]);

    expect(await countIn(collections.requestDrafts, { ownerId: member.authUserId })).toBe(0);
    expect(await countIn(collections.requestDecisions, { requestId })).toBe(0);
    // An ordinary submit touches no guard.
    expect(await guardVersions()).toEqual(before);
  });

  it("refuses answers a submit can't accept, naming fields only, and writes nothing", async () => {
    const clock = { at: start };
    const service = serviceAt(clock);
    const member = await addReport();
    const incomplete = await draftFor(service, member, await publish(), {
      dates: { start: "2027-03-10", end: "2027-03-12" },
    });
    const error = await refused(service.submit(as(member), incomplete, http), "invalid_input");
    expect(error.problems).toEqual({ leaveType: "required" });

    // A start date valid when saved is too early by the time of the submit.
    const form = await publish();
    const early = await draftFor(service, member, form);
    clock.at = new Date("2027-03-10T09:00:00Z");
    const late = await refused(service.submit(as(member), early, http), "invalid_input");
    expect(late.problems).toEqual({ dates: "too_early" });
    expect(late.message).not.toContain("2027");
    expect(await writtenBy(member)).toEqual(nothing);
  });

  it("refuses a malformed key, version or HTTP request id before reading anything", async () => {
    const service = serviceAt({ at: start });
    const member = await addReport();
    const draft = await draftFor(service, member, await publish());
    for (const [input, options] of [
      [{ ...draft, submitKey: "x".repeat(32) }, http],
      [{ ...draft, submitKey: draft.submitKey.toUpperCase() }, http],
      [{ ...draft, version: 0 }, http],
      [{ ...draft, version: 1.5 }, http],
      [draft, { requestId: "" }],
      [draft, { requestId: "a b" }],
      [draft, { requestId: "r".repeat(101) }],
    ] as const) {
      await refused(service.submit(as(member), input, options), "invalid_input");
    }
    expect(await writtenBy(member)).toEqual(nothing);
  });

  it("refuses a stale draft version as conflict, and a key that isn't the draft's as not_found", async () => {
    const service = serviceAt({ at: start });
    const member = await addReport();
    const form = await publish();
    const draft = await draftFor(service, member, form);
    await service.saveDraft(as(member), {
      ...form,
      formVersionId: form.versionId,
      values: complete,
      version: 1,
    });
    await refused(service.submit(as(member), draft, http), "conflict");
    await refused(
      service.submit(as(member), { ...draft, submitKey: "0".repeat(32), version: 2 }, http),
      "not_found",
    );
    expect(await writtenBy(member)).toEqual(nothing);
  });
});

describe("what the page needs to submit", () => {
  it("gives the owner the submit key on create and with their draft, and a new key for a new draft", async () => {
    const service = serviceAt({ at: start });
    const member = await addReport();
    const form = await publish();
    const created = await service.saveDraft(as(member), {
      ...form,
      formVersionId: form.versionId,
      values: {},
      version: null,
    });
    expect(created.submitKey).toMatch(/^[0-9a-f]{32}$/);
    const again = await service.saveDraft(as(member), {
      ...form,
      formVersionId: form.versionId,
      values: complete,
      version: 1,
    });
    // A later save keeps the key and doesn't repeat it.
    expect(again).toEqual({ draftId: created.draftId, version: 2 });
    expect(await service.myDraft(as(member), form.formId)).toMatchObject({
      submitKey: created.submitKey,
      version: 2,
    });
    // The key from myDraft is the one submit takes.
    const mine = (await service.myDraft(as(member), form.formId))!;
    await service.submit(
      as(member),
      { formId: form.formId, submitKey: mine.submitKey, version: mine.version },
      http,
    );
    // A new draft of the same form gets a key of its own.
    const next = await service.saveDraft(as(member), {
      ...form,
      formVersionId: form.versionId,
      values: {},
      version: null,
    });
    expect(next.submitKey).not.toBe(created.submitKey);
    // Nobody else reads the owner's key.
    expect(await service.myDraft(as(await addReport()), form.formId)).toBeNull();
  });

  it("lists the member's live drafts, newest first, marking those of forms they can no longer use", async () => {
    const clock = { at: start };
    const service = serviceAt(clock);
    const member = await addReport();
    const [usable, retired, moved, expired] = await Promise.all([
      publish(),
      publish(),
      publish(),
      publish(),
    ]);
    await draftFor(service, member, expired, {});
    clock.at = new Date(start.getTime() + 60_000);
    await draftFor(service, member, retired, {});
    clock.at = new Date(start.getTime() + 120_000);
    await draftFor(service, member, moved, {});
    clock.at = new Date(start.getTime() + 180_000);
    await draftFor(service, member, usable, {});
    await service.saveDraft(as(member), {
      ...usable,
      formVersionId: usable.versionId,
      values: complete,
      version: 1,
    });
    await root
      .collection(collections.forms)
      .updateOne({ _id: idOf(retired.formId) } as Document, { $set: { status: "retired" } });
    await root
      .collection(collections.formVersions)
      .updateOne({ _id: idOf(moved.versionId) } as Document, { $set: { audiences: ["managers"] } });
    // Past the first draft's lifetime but not the others'.
    await root
      .collection(collections.requestDrafts)
      .updateOne({ ownerId: member.authUserId, formId: idOf(expired.formId) } as Document, {
        $set: { expiresAt: new Date(clock.at.getTime() - 1) },
      });
    const slugOf = (form: Published) => `form-${form.formId}`;
    expect(await service.myDrafts(as(member))).toEqual([
      {
        formId: usable.formId,
        slug: slugOf(usable),
        title: leaveRequest.title,
        version: 2,
        usable: true,
      },
      {
        formId: moved.formId,
        slug: slugOf(moved),
        title: leaveRequest.title,
        version: 1,
        usable: false,
      },
      {
        formId: retired.formId,
        slug: slugOf(retired),
        title: leaveRequest.title,
        version: 1,
        usable: false,
      },
    ]);
    // An unusable draft is still discarded from the list.
    await service.discardDraft(as(member), retired.formId, 1);
    expect((await service.myDrafts(as(member))).map((draft) => draft.formId)).toEqual([
      usable.formId,
      moved.formId,
    ]);
    // Another member sees none of them, and a disabled member can't list.
    expect(await service.myDrafts(as(await addReport()))).toEqual([]);
    const disabled = await addReport({ status: "disabled" });
    await refused(service.myDrafts(as(disabled)), "not_authorized");
  });
});

describe("one request per draft", () => {
  it("answers the same id to 10 concurrent submits of one draft, writing one of each, over 20 rounds (F1)", async () => {
    const service = serviceAt({ at: start });
    const form = await publish();
    for (let round = 0; round < 20; round++) {
      const member = await addReport();
      const draft = await draftFor(service, member, form);
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => service.submit(as(member), draft, http)),
      );
      const ids = new Set(
        results.map((result) =>
          result.status === "fulfilled" ? result.value.requestId : codeOf(result),
        ),
      );
      expect(ids.size, `round ${round}`).toBe(1);
      expect([...ids][0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(await writtenBy(member), `round ${round}`).toEqual(one);
      // The day's count went up by exactly one.
      expect(await submitCount(member, start), `round ${round}`).toBe(1);
    }
  });

  it("answers a later repeat with the same id and writes nothing more (F3)", async () => {
    const service = serviceAt({ at: start });
    const member = await addReport();
    const form = await publish();
    const draft = await draftFor(service, member, form);
    const first = await service.submit(as(member), draft, http);
    // The draft is gone and the form has moved on: the repeat still finds the request it made.
    await republish(form);
    expect(await service.submit(as(member), draft, http)).toEqual(first);
    expect(await writtenBy(member)).toEqual(one);
  });

  it("never finds another member's request by its key", async () => {
    const service = serviceAt({ at: start });
    const owner = await addReport();
    const other = await addReport();
    const form = await publish();
    const draft = await draftFor(service, owner, form);
    const { requestId } = await service.submit(as(owner), draft, http);
    await refused(service.submit(as(other), draft, http), "not_found");
    expect(await writtenBy(other)).toEqual(nothing);
    expect(
      await root.collection<Document>(collections.requests).findOne({ _id: requestId as never }),
    ).toMatchObject({ requesterId: owner.authUserId, version: 1 });
  });

  it("leaves one of each when a write conflict makes the transaction run again (F16)", async () => {
    let calls = 0;
    const service = serviceAt(
      { at: start },
      {
        beforeDraftRemoved: async (draftId) => {
          calls += 1;
          // On the first attempt only, change the draft from outside the transaction (to a value
          // it doesn't already have, or nothing is written), so its removal conflicts and the
          // whole transaction runs again.
          if (calls === 1) {
            await root
              .collection<Document>(collections.requestDrafts)
              .updateOne(
                { _id: draftId as never },
                { $set: { updatedAt: new Date(start.getTime() + 1) } },
              );
          }
        },
      },
    );
    const member = await addReport();
    const draft = await draftFor(service, member, await publish());
    const { requestId } = await service.submit(as(member), draft, http);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(await writtenBy(member)).toEqual(one);
    expect(
      await root.collection<Document>(collections.requests).findOne({ _id: requestId as never }),
    ).not.toBeNull();
  });
});

describe("the form must still be the draft's", () => {
  it("refuses a draft saved on an older version as form_changed, whatever the page sends (F4)", async () => {
    const service = serviceAt({ at: start });
    const member = await addReport();
    const form = await publish();
    const draft = await draftFor(service, member, form);
    const next = await republish(form);
    // The page may already show the new version; the draft itself is still on the old one.
    await refused(service.submit(as(member), draft, http), "form_changed");
    expect(await writtenBy(member)).toEqual(nothing);
    expect(await countIn(collections.requestDrafts, { ownerId: member.authUserId })).toBe(1);

    // Saving on the current version moves the draft, and the submit goes through on it.
    await service.saveDraft(as(member), {
      ...form,
      formVersionId: next,
      values: complete,
      version: 1,
    });
    const { requestId } = await service.submit(as(member), { ...draft, version: 2 }, http);
    expect(
      await root.collection<Document>(collections.requests).findOne({ _id: requestId as never }),
    ).toMatchObject({ formVersionId: idOf(next) });
  });

  it("refuses a retired or no-longer-matching form as not_found, and the draft stays discardable", async () => {
    const service = serviceAt({ at: start });
    for (const change of ["retired", "audience"] as const) {
      const member = await addReport();
      const form = await publish();
      const draft = await draftFor(service, member, form);
      if (change === "retired") {
        await root
          .collection(collections.forms)
          .updateOne({ _id: idOf(form.formId) } as Document, { $set: { status: "retired" } });
      } else {
        await root
          .collection(collections.formVersions)
          .updateOne({ _id: idOf(form.versionId) } as Document, {
            $set: { audiences: ["managers"] },
          });
      }
      await refused(service.submit(as(member), draft, http), "not_found");
      expect(await writtenBy(member)).toEqual(nothing);
      await service.discardDraft(as(member), form.formId, draft.version);
      expect(await countIn(collections.requestDrafts, { ownerId: member.authUserId })).toBe(0);
    }
  });

  it("refuses a forged form id as not_found, writing nothing, and the draft still submits", async () => {
    const service = serviceAt({ at: start });
    const member = await addReport();
    const form = await publish();
    const draft = await draftFor(service, member, form);
    // A form the member may use but has no draft of, one for another audience, a retired one, an
    // unknown id and one that isn't an id at all: each is refused, whatever key and version come
    // with it.
    const undrafted = await publish();
    const otherAudience = await publish(["managers"]);
    const retired = await publish();
    await root
      .collection(collections.forms)
      .updateOne({ _id: idOf(retired.formId) } as Document, { $set: { status: "retired" } });
    for (const formId of [
      undrafted.formId,
      otherAudience.formId,
      retired.formId,
      String(org.newId()),
      "not-an-id",
    ]) {
      const error = await refused(
        service.submit(as(member), { ...draft, formId }, http),
        "not_found",
      );
      expect(error.problems, formId).toBeUndefined();
      expect(await writtenBy(member), formId).toEqual(nothing);
    }
    expect(await countIn(collections.requestDrafts, { ownerId: member.authUserId })).toBe(1);
    // The key and version were the draft's own: with its own form id it goes through.
    await service.submit(as(member), draft, http);
    expect(await writtenBy(member)).toEqual(one);
  });

  it("refuses a disabled member and a terminated person, writing nothing", async () => {
    const service = serviceAt({ at: start });
    const form = await publish();
    for (const change of [
      { status: "disabled" },
      { employmentStatus: "terminated", leftOn: new Date("2027-02-28") },
    ]) {
      const member = await addReport();
      const draft = await draftFor(service, member, form);
      if ("status" in change) {
        await root
          .collection(collections.memberships)
          .updateOne({ _id: member.authUserId } as Document, { $set: change });
      } else {
        await root
          .collection(collections.people)
          .updateOne({ _id: member.person._id } as Document, { $set: change });
      }
      await refused(service.submit(as(member), draft, http), "not_authorized");
      expect(await writtenBy(member)).toEqual(nothing);
    }
  });
});

describe("the daily submit limit (F17)", () => {
  it("stops 25 concurrent submits at exactly 20, writing nothing for the rest, and starts again the next day, over 20 rounds", async () => {
    const clock = { at: start };
    const service = serviceAt(clock);
    // The forms are shared: a draft, and so the count, is each round's own member's.
    const forms = await Promise.all(Array.from({ length: 26 }, () => publish()));
    for (let round = 0; round < 20; round++) {
      clock.at = start;
      const member = await addReport();
      const drafts = [];
      for (const form of forms) drafts.push(await draftFor(service, member, form));

      const results = await Promise.allSettled(
        drafts.slice(0, 25).map((draft) => service.submit(as(member), draft, http)),
      );
      const codes = results.map(codeOf);
      expect(
        codes.filter((code) => code === "ok"),
        `round ${round}`,
      ).toHaveLength(20);
      expect(
        codes.filter((code) => code !== "ok"),
        `round ${round}`,
      ).toEqual(Array(5).fill("rate_limited"));
      expect(await writtenBy(member), `round ${round}`).toEqual({
        requests: 20,
        records: 20,
        answers: 20,
        audits: 20,
        events: 20,
      });
      expect(await submitCount(member, start), `round ${round}`).toBe(20);
      // The refused drafts are kept.
      expect(
        await countIn(collections.requestDrafts, { ownerId: member.authUserId }),
        `round ${round}`,
      ).toBe(6);

      clock.at = new Date("2027-03-02T00:00:01Z");
      await service.submit(as(member), drafts[25]!, http);
      expect((await writtenBy(member)).requests, `round ${round}`).toBe(21);
    }
  }, 300_000);
});

describe("the top of the organisation", () => {
  it("skips the manager step for someone with no manager, recording why, and touches only reportingLines", async () => {
    const service = serviceAt({ at: start });
    const top = await addMember(root, org);
    const before = await guardVersions();
    const { requestId } = await service.submit(
      as(top),
      await draftFor(service, top, await publish()),
      http,
    );
    expect(
      await root.collection<Document>(collections.requests).findOne({ _id: requestId as never }),
    ).toMatchObject({
      step: 1,
      currentKind: "hr",
      steps: [
        { kind: "manager", state: "skipped" },
        { kind: "hr", state: "pending" },
      ],
    });
    const decision = await root
      .collection<Document>(collections.requestDecisions)
      .findOne({ requestId });
    expect(decision).toMatchObject({
      stepIndex: 0,
      stepKind: "manager",
      outcome: "skipped",
      deciderId: null,
      deciderPersonId: null,
      sawVersion: 1,
      at: start,
    });
    expect(
      await root.collection<Document>(collections.requestNotes).findOne({ _id: decision!._id }),
    ).toEqual({ _id: decision!._id, requestId, note: topOfOrganisationNote });
    const kinds = (
      await root
        .collection<Document>(collections.requestEvents)
        .find({ requestRef: requestId })
        .toArray()
    ).map((event) => [event.kind, event.stepKind ?? null, event.outcome ?? null]);
    // Skipped at submit, and said so, so no one is told the request moved to HR.
    expect(kinds).toEqual([
      ["submitted", null, null],
      ["step_decided", "manager", "auto_skipped"],
    ]);
    expect(await guardVersions()).toEqual({
      ...before,
      reportingLines: before.reportingLines! + 1,
    });
  });

  it("skips nothing on an HR-only form, with or without a manager, and touches no guard", async () => {
    const service = serviceAt({ at: start });
    const form = await publish(["all"], addressChange);
    const values = {
      line1: "1 Example Street",
      city: "Madrid",
      postcode: "28001",
      country: "Spain",
      effectiveFrom: "2027-03-15",
      confirmed: true,
    };
    for (const member of [await addMember(root, org), await addReport()]) {
      const before = await guardVersions();
      const { requestId } = await service.submit(
        as(member),
        await draftFor(service, member, form, values),
        http,
      );
      expect(
        await root.collection<Document>(collections.requests).findOne({ _id: requestId as never }),
      ).toMatchObject({ step: 0, currentKind: "hr", steps: [{ kind: "hr", state: "pending" }] });
      expect(await countIn(collections.requestDecisions, { requestId })).toBe(0);
      expect(await guardVersions()).toEqual(before);
    }
  });

  it("lays out a new request's steps", () => {
    expect(firstSteps(["manager", "hr"], true)).toEqual({
      steps: [
        { kind: "manager", state: "pending" },
        { kind: "hr", state: "waiting" },
      ],
      step: 0,
      currentKind: "manager",
      skipped: false,
    });
    expect(firstSteps(["manager", "hr"], false)).toMatchObject({ step: 1, skipped: true });
    expect(firstSteps(["hr"], false)).toMatchObject({ step: 0, currentKind: "hr", skipped: false });
  });
});

describe("the test-only retry hook", () => {
  const hook = async () => {};

  it("is refused outside tests, when the service is created", () => {
    for (const environment of ["production", "development"]) {
      vi.stubEnv("NODE_ENV", environment);
      try {
        expect(() => serviceAt({ at: start }, { beforeDraftRemoved: hook })).toThrow(/test hook/);
        // Without the hook the service is created as usual.
        expect(() => serviceAt({ at: start })).not.toThrow();
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });

  it("is named by no application file but the request service", () => {
    const source = join(process.cwd(), "src");
    const files = readdirSync(source, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.tsx?$/.test(file))
      .filter((file) => readFileSync(join(source, file), "utf8").includes("beforeDraftRemoved"))
      .map((file) => relative(process.cwd(), join(source, file)));
    expect(files).toEqual(["src/lib/data/internal/privileged/request-service.ts"]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
