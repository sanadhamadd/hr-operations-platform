import { createHash } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import { actingUser } from "@/lib/data/internal/privileged/people-service";
import {
  createRequestService,
  draftLifetimeMs,
  RequestServiceError,
  requestsUser,
  type RequestService,
} from "@/lib/data/internal/privileged/request-service";
import { userNames } from "@/lib/data/internal/setup";
import type { FormDefinition } from "@/lib/forms/fields";
import { addressChange, leaveRequest } from "@/lib/forms/samples";

import { addMember, addOrg, useAppDatabase, type Org } from "./access/fixtures";
import type { TestDatabase } from "./support";

vi.mock("server-only", () => ({}));

/*
 * Drafts on the real server: one per member and form, guarded by its version, private until
 * submitted, with a daily save limit that autosave can't use up.
 */

let db: TestDatabase;
let root: Db;
let requestsDb: Db;
let org: Org;
let employee: { authUserId: string };
let colleague: { authUserId: string };
let manager: { authUserId: string };
let hr: { authUserId: string };

const start = new Date("2027-03-01T09:00:00Z");
const seconds = (n: number) => new Date(start.getTime() + n * 1_000);

/** A service whose clock reads `clock.at`, with a small daily save limit when given. */
function serviceAt(clock: { at: Date }, dailySaveLimit?: number): RequestService {
  return createRequestService({
    client: requestsDb.client,
    database: db.name,
    now: () => clock.at,
    ...(dailySaveLimit === undefined ? {} : { dailySaveLimit }),
  });
}

const as = (member: { authUserId: string }) => actingUser({ userId: member.authUserId });

type Published = { formId: string; versionId: string };

/** Writes a form and its first version as the publisher would, with these audiences. */
async function publish(
  audiences: readonly string[],
  status: "active" | "retired" = "active",
  definition: FormDefinition = leaveRequest,
): Promise<Published> {
  const formId = org.newId();
  const versionId = org.newId();
  await root.collection(collections.formVersions).insertOne({
    _id: versionId,
    formId,
    number: 1,
    title: leaveRequest.title,
    description: leaveRequest.description,
    audiences: [...audiences],
    chain: [...leaveRequest.chain],
    fields: structuredClone(definition.fields),
    publishedAt: start,
  } as Document);
  await root.collection(collections.forms).insertOne({
    _id: formId,
    slug: `leave-${String(formId)}`,
    status,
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
    .findOne({ formId: { $eq: idOf(form.formId) } } as Document);
  await root
    .collection(collections.formVersions)
    .insertOne({ ...first, _id: versionId, number: 2 } as Document);
  await root.collection(collections.forms).updateOne({ _id: idOf(form.formId) } as Document, {
    $set: { current: { versionId, number: 2 } },
  });
  return String(versionId);
}

let ObjectIdClass: new (hex: string) => unknown;
const idOf = (hex: string) => new ObjectIdClass(hex);

const complete = { leaveType: "annual", dates: { start: "2027-03-10", end: "2027-03-12" } };

const draftOf = (owner: { authUserId: string }, form: Published) =>
  root
    .collection<Document>(collections.requestDrafts)
    .findOne({ ownerId: owner.authUserId, formId: idOf(form.formId) });

const codeOf = (result: PromiseSettledResult<unknown>) =>
  result.status === "fulfilled" ? "ok" : (result.reason as RequestServiceError).code;

async function refused(work: Promise<unknown>, code: RequestServiceError["code"]) {
  const error = await work.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(RequestServiceError);
  expect((error as RequestServiceError).code).toBe(code);
  return error as RequestServiceError;
}

let everyone: Published;
let payroll: Published;
let managers: Published;
let otherDepartment: Published;

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  requestsDb = await db.as("requests");
  org = await addOrg(root);
  ObjectIdClass = (org.newId() as object).constructor as new (hex: string) => unknown;
  employee = await addMember(root, org);
  colleague = await addMember(root, org);
  manager = await addMember(root, org, { role: "manager" });
  hr = await addMember(root, org, { role: "hr", permissions: [] });
  everyone = await publish(["all"]);
  payroll = await publish([String(org.departmentId)]);
  managers = await publish(["managers"]);
  otherDepartment = await publish([String(org.newId())]);
}, 180_000);

afterAll(async () => {
  await db?.drop();
});

describe("saving a draft", () => {
  it("creates, saves again and discards a draft", async () => {
    const service = serviceAt({ at: start });
    const form = await publish(["all"]);
    const created = await service.saveDraft(as(employee), {
      ...form,
      formVersionId: form.versionId,
      values: { leaveType: "annual" },
      version: null,
    });
    expect(created.version).toBe(1);
    const again = await service.saveDraft(as(employee), {
      ...form,
      formVersionId: form.versionId,
      values: complete,
      version: 1,
    });
    expect(again).toEqual({ draftId: created.draftId, version: 2 });
    const mine = await service.myDraft(as(employee), form.formId);
    expect(mine).toMatchObject({ draftId: created.draftId, values: complete, version: 2 });
    expect((await draftOf(employee, form))?.submitKey).toMatch(/^[0-9a-f]{32}$/);

    await service.discardDraft(as(employee), form.formId, 2);
    expect(await service.myDraft(as(employee), form.formId)).toBeNull();
    expect(await draftOf(employee, form)).toBeNull();
  });

  it("keeps an incomplete draft: a required choice left empty, half a date range", async () => {
    const service = serviceAt({ at: start });
    const form = await publish(["all"]);
    await service.saveDraft(as(employee), {
      ...form,
      formVersionId: form.versionId,
      values: { dates: { start: "2027-03-10", end: "" }, note: "Back on Monday." },
      version: null,
    });
    expect((await draftOf(employee, form))?.values).toEqual({ note: "Back on Monday." });
  });

  it("keeps a draft with a required box not yet ticked, dropping only that box", async () => {
    const service = serviceAt({ at: start });
    const form = await publish(["all"], "active", addressChange);
    const values = Object.fromEntries(
      addressChange.fields
        .filter((field) => field.type === "text" && field.required)
        .map((field) => [field.key, "1 Example Street"]),
    );
    await service.saveDraft(as(employee), {
      ...form,
      formVersionId: form.versionId,
      values: { ...values, confirmed: false },
      version: null,
    });
    expect((await draftOf(employee, form))?.values).toEqual(values);
  });

  it("refuses a value a submit would refuse for what it is, naming the field and never the value", async () => {
    const service = serviceAt({ at: start });
    const form = await publish(["all"]);
    const error = await refused(
      service.saveDraft(as(employee), {
        ...form,
        formVersionId: form.versionId,
        values: { leaveType: "sabbatical-secret", dates: { start: "2027-03-10", end: "" } },
        version: null,
      }),
      "invalid_input",
    );
    expect(error.problems).toEqual({ leaveType: "not_an_option" });
    expect(error.message).not.toContain("sabbatical-secret");
    expect(await draftOf(employee, form)).toBeNull();
  });

  it("refuses unknown fields with the whole-form problem", async () => {
    const service = serviceAt({ at: start });
    const form = await publish(["all"]);
    const error = await refused(
      service.saveDraft(as(employee), {
        ...form,
        formVersionId: form.versionId,
        values: { salary: 1 },
        version: null,
      }),
      "invalid_input",
    );
    expect(error.problems).toEqual({ "": "unknown_field" });
  });

  it("refuses an answers object with more keys than the form has fields before checking them", async () => {
    const service = serviceAt({ at: start });
    const form = await publish(["all"]);
    const huge = Object.fromEntries(
      Array.from({ length: 10_000 }, (_, index) => [`k${index}`, "x"]),
    );
    const oneTooMany = { ...complete, note: "Hi", extra: "x" };
    for (const values of [huge, oneTooMany]) {
      const error = await refused(
        service.saveDraft(as(employee), {
          ...form,
          formVersionId: form.versionId,
          values,
          version: null,
        }),
        "invalid_input",
      );
      expect(error.problems).toEqual({ "": "unknown_field" });
    }
    expect(await draftOf(employee, form)).toBeNull();
  });

  it("sets the draft to expire 30 days after its last save", async () => {
    const clock = { at: start };
    const service = serviceAt(clock);
    const form = await publish(["all"]);
    await service.saveDraft(as(employee), {
      ...form,
      formVersionId: form.versionId,
      values: {},
      version: null,
    });
    clock.at = seconds(3_600);
    await service.saveDraft(as(employee), {
      ...form,
      formVersionId: form.versionId,
      values: {},
      version: 1,
    });
    const draft = await draftOf(employee, form);
    expect(draft?.updatedAt).toEqual(clock.at);
    expect(draft?.expiresAt).toEqual(new Date(clock.at.getTime() + draftLifetimeMs));
  });
});

describe("one draft per member and form", () => {
  it("lets only one of two concurrent saves of the same version win", async () => {
    const service = serviceAt({ at: start });
    const form = await publish(["all"]);
    const input = { ...form, formVersionId: form.versionId };
    await service.saveDraft(as(employee), { ...input, values: {}, version: null });
    const results = await Promise.allSettled([
      service.saveDraft(as(employee), { ...input, values: { leaveType: "annual" }, version: 1 }),
      service.saveDraft(as(employee), { ...input, values: { leaveType: "unpaid" }, version: 1 }),
    ]);
    expect(results.map(codeOf).sort()).toEqual(["conflict", "ok"]);
    expect((await draftOf(employee, form))?.version).toBe(2);
  });

  it("refuses a save over a newer version, writing nothing", async () => {
    const service = serviceAt({ at: start });
    const form = await publish(["all"]);
    const input = { ...form, formVersionId: form.versionId };
    await service.saveDraft(as(employee), { ...input, values: {}, version: null });
    await service.saveDraft(as(employee), { ...input, values: complete, version: 1 });
    await refused(
      service.saveDraft(as(employee), { ...input, values: {}, version: 1 }),
      "conflict",
    );
    await refused(
      service.saveDraft(as(employee), { ...input, values: {}, version: null }),
      "conflict",
    );
    expect(await draftOf(employee, form)).toMatchObject({ version: 2, values: complete });
  });

  it("lets only one of two concurrent first saves create the draft", async () => {
    const service = serviceAt({ at: start });
    const form = await publish(["all"]);
    const input = { ...form, formVersionId: form.versionId, values: {}, version: null };
    const results = await Promise.allSettled([
      service.saveDraft(as(employee), input),
      service.saveDraft(as(employee), input),
    ]);
    expect(results.map(codeOf).sort()).toEqual(["conflict", "ok"]);
    expect(
      await root
        .collection(collections.requestDrafts)
        .countDocuments({ ownerId: employee.authUserId, formId: idOf(form.formId) } as Document),
    ).toBe(1);
  });

  it("reads an expired draft as absent, and replaces it with a new id and submit key", async () => {
    const clock = { at: start };
    const service = serviceAt(clock);
    const form = await publish(["all"]);
    const input = { ...form, formVersionId: form.versionId };
    const first = await service.saveDraft(as(employee), { ...input, values: {}, version: null });
    const firstKey = (await draftOf(employee, form))?.submitKey;

    clock.at = new Date(start.getTime() + draftLifetimeMs + 1_000);
    expect(await service.myDraft(as(employee), form.formId)).toBeNull();
    // The TTL hasn't run, so the expired draft is still stored; a stale version can't revive it.
    await refused(
      service.saveDraft(as(employee), { ...input, values: {}, version: 1 }),
      "conflict",
    );
    const second = await service.saveDraft(as(employee), { ...input, values: {}, version: null });
    expect(second.draftId).not.toBe(first.draftId);
    expect(second.version).toBe(1);
    expect((await draftOf(employee, form))?.submitKey).not.toBe(firstKey);
  });

  it("discards an absent or expired draft as a success, and refuses a stale version", async () => {
    const clock = { at: start };
    const service = serviceAt(clock);
    const form = await publish(["all"]);
    await service.discardDraft(as(employee), form.formId, 1);
    const input = { ...form, formVersionId: form.versionId };
    await service.saveDraft(as(employee), { ...input, values: {}, version: null });
    await service.saveDraft(as(employee), { ...input, values: {}, version: 1 });
    await refused(service.discardDraft(as(employee), form.formId, 1), "conflict");
    expect(await draftOf(employee, form)).not.toBeNull();
    clock.at = new Date(start.getTime() + draftLifetimeMs + 1_000);
    await service.discardDraft(as(employee), form.formId, 2);
  });
});

describe("the daily save limit", () => {
  const dailyKey = (member: { authUserId: string }, day: string) =>
    createHash("sha256").update(`${member.authUserId}:save:${day}`).digest("hex");
  const countOf = async (member: { authUserId: string }, day: string) =>
    Number(
      (
        await root
          .collection<Document>(collections.dailyCounts)
          .findOne({ _id: dailyKey(member, day) as never })
      )?.count ?? 0,
    );

  it("counts a save, but not one within five seconds of the last, and stops at the limit", async () => {
    const member = await addMember(root, org);
    const clock = { at: start };
    const service = serviceAt(clock, 2);
    const form = await publish(["all"]);
    const input = { ...form, formVersionId: form.versionId, values: {} };
    await service.saveDraft(as(member), { ...input, version: null });
    clock.at = seconds(2);
    await service.saveDraft(as(member), { ...input, version: 1 });
    expect(await countOf(member, "2027-03-01")).toBe(1);
    clock.at = seconds(10);
    await service.saveDraft(as(member), { ...input, version: 2 });
    expect(await countOf(member, "2027-03-01")).toBe(2);

    clock.at = seconds(20);
    await refused(service.saveDraft(as(member), { ...input, version: 3 }), "rate_limited");
    expect((await draftOf(member, form))?.version).toBe(3);
    expect(await countOf(member, "2027-03-01")).toBe(2);

    // The count is kept under a hash, never the plain account id.
    const stored = await root
      .collection(collections.dailyCounts)
      .countDocuments({ _id: { $regex: member.authUserId } } as Document);
    expect(stored).toBe(0);

    clock.at = new Date("2027-03-02T00:00:01Z");
    await service.saveDraft(as(member), { ...input, version: 3 });
    expect(await countOf(member, "2027-03-02")).toBe(1);
  });

  it("counts a chain of quick saves from the last counted one, so autosave can't avoid the limit", async () => {
    const member = await addMember(root, org);
    const clock = { at: start };
    const service = serviceAt(clock);
    const form = await publish(["all"]);
    const input = { ...form, formVersionId: form.versionId, values: {} };
    // A save every four seconds: each is under five seconds after the one before it, but the
    // third, fifth and seventh are five or more after the last counted save.
    for (let index = 0; index < 7; index++) {
      clock.at = seconds(index * 4);
      await service.saveDraft(as(member), { ...input, version: index === 0 ? null : index });
    }
    expect(await countOf(member, "2027-03-01")).toBe(4);
    const draft = await draftOf(member, form);
    expect(draft?.version).toBe(7);
    // The last counted save was at 24 seconds, the last save too; the expiry follows every save.
    expect(draft?.updatedAt).toEqual(seconds(24));
    expect(draft?.expiresAt).toEqual(new Date(seconds(24).getTime() + draftLifetimeMs));
  });

  it("never lets concurrent saves at the limit's edge both pass, over 20 rounds (F17)", async () => {
    const service = serviceAt({ at: start }, 1);
    const forms = await Promise.all([publish(["all"]), publish(["all"])]);
    for (let round = 0; round < 20; round++) {
      const member = await addMember(root, org);
      const results = await Promise.allSettled(
        forms.map((form) =>
          service.saveDraft(as(member), {
            ...form,
            formVersionId: form.versionId,
            values: {},
            version: null,
          }),
        ),
      );
      expect(results.map(codeOf).sort()).toEqual(["ok", "rate_limited"]);
      expect(await countOf(member, "2027-03-01")).toBe(1);
    }
  });
});

describe("who may save", () => {
  const saveTo = (service: RequestService, member: { authUserId: string }, form: Published) =>
    service.saveDraft(as(member), {
      ...form,
      formVersionId: form.versionId,
      values: {},
      version: null,
    });

  it("refuses a disabled member and a terminated person, writing nothing", async () => {
    const service = serviceAt({ at: start });
    const disabled = await addMember(root, org, { status: "disabled" });
    const leaver = await addMember(
      root,
      org,
      {},
      { employmentStatus: "terminated", leftOn: new Date("2027-02-28") },
    );
    await refused(saveTo(service, disabled, everyone), "not_authorized");
    await refused(saveTo(service, leaver, everyone), "not_authorized");
    expect(await draftOf(disabled, everyone)).toBeNull();
    expect(await draftOf(leaver, everyone)).toBeNull();
  });

  it("refuses a form outside the member's audiences exactly as an unknown or retired one", async () => {
    const service = serviceAt({ at: start });
    const retired = await publish(["all"], "retired");
    const unknown = { formId: String(org.newId()), versionId: String(org.newId()) };
    for (const form of [otherDepartment, managers, retired, unknown]) {
      const error = await refused(saveTo(service, colleague, form), "not_found");
      expect(error.message).toBe("No such form.");
    }
    await refused(
      service.saveDraft(as(colleague), {
        formId: "not-an-id",
        formVersionId: "x",
        values: {},
        version: null,
      }),
      "not_found",
    );
  });

  it("lets a member use their department's form and a manager a managers form", async () => {
    const service = serviceAt({ at: start });
    await saveTo(service, colleague, payroll);
    await saveTo(service, manager, managers);
    expect(await draftOf(colleague, payroll)).not.toBeNull();
    expect(await draftOf(manager, managers)).not.toBeNull();
  });

  it("gives HR no wildcard: only the forms for everyone, their department or HR", async () => {
    const service = serviceAt({ at: start });
    const hrOnly = await publish(["hr"]);
    for (const form of [otherDepartment, managers]) {
      const error = await refused(saveTo(service, hr, form), "not_found");
      expect(error.message).toBe("No such form.");
      expect(await draftOf(hr, form)).toBeNull();
    }
    await saveTo(service, hr, hrOnly);
    await saveTo(service, hr, everyone);
    // The HR audience is HR's alone: a manager or an employee can't use that form.
    await refused(saveTo(service, manager, hrOnly), "not_found");
    await refused(saveTo(service, colleague, hrOnly), "not_found");
  });

  it("refuses a form version that is no longer current as form_changed", async () => {
    const service = serviceAt({ at: start });
    const form = await publish(["all"]);
    await service.saveDraft(as(employee), {
      ...form,
      formVersionId: form.versionId,
      values: {},
      version: null,
    });
    const next = await republish(form);
    await refused(
      service.saveDraft(as(employee), {
        ...form,
        formVersionId: form.versionId,
        values: complete,
        version: 1,
      }),
      "form_changed",
    );
    expect((await draftOf(employee, form))?.version).toBe(1);
    await service.saveDraft(as(employee), {
      ...form,
      formVersionId: next,
      values: complete,
      version: 1,
    });
  });

  it("shows a draft saved on an older version for review, and moves it to the current one on save", async () => {
    const service = serviceAt({ at: start });
    const form = await publish(["all"]);
    await service.saveDraft(as(employee), {
      ...form,
      formVersionId: form.versionId,
      values: { leaveType: "annual" },
      version: null,
    });
    expect(await service.myDraft(as(employee), form.formId)).toMatchObject({
      formVersionId: form.versionId,
      needsReview: false,
    });
    const next = await republish(form);
    // The values are still the older version's until the member saves on the new one.
    expect(await service.myDraft(as(employee), form.formId)).toMatchObject({
      formVersionId: form.versionId,
      needsReview: true,
      values: { leaveType: "annual" },
    });
    await service.saveDraft(as(employee), {
      ...form,
      formVersionId: next,
      values: complete,
      version: 1,
    });
    expect(String((await draftOf(employee, form))?.formVersionId)).toBe(next);
    expect(await service.myDraft(as(employee), form.formId)).toMatchObject({
      formVersionId: next,
      needsReview: false,
      values: complete,
      version: 2,
    });
  });

  it("reads no draft of a form the member may no longer use, and still lets them discard it", async () => {
    const service = serviceAt({ at: start });
    for (const change of ["retired", "audience"] as const) {
      const form = await publish(["all"]);
      await saveTo(service, employee, form);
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
      expect(await service.myDraft(as(employee), form.formId)).toBeNull();
      // Their own answers are theirs to remove, whatever the form now is.
      await service.discardDraft(as(employee), form.formId, 1);
      expect(await draftOf(employee, form)).toBeNull();
    }
  });

  it("never reads or changes another member's draft", async () => {
    const service = serviceAt({ at: start });
    const form = await publish(["all"]);
    await saveTo(service, employee, form);
    expect(await service.myDraft(as(colleague), form.formId)).toBeNull();
    await service.discardDraft(as(colleague), form.formId, 1);
    expect(await draftOf(employee, form)).not.toBeNull();
    // The colleague's own first save makes their own draft, beside the employee's.
    await saveTo(service, colleague, form);
    expect((await draftOf(employee, form))?.version).toBe(1);
  });
});

describe("what a draft leaves behind", () => {
  it("writes no audit event, request event, request or record", async () => {
    const counts = async () =>
      Promise.all(
        [
          collections.auditEvents,
          collections.requestEvents,
          collections.requests,
          collections.requestRecords,
          collections.requestAnswers,
        ].map((name) => root.collection(name).countDocuments({})),
      );
    const before = await counts();
    const service = serviceAt({ at: start });
    const form = await publish(["all"]);
    const input = { ...form, formVersionId: form.versionId };
    await service.saveDraft(as(employee), { ...input, values: {}, version: null });
    await service.saveDraft(as(employee), { ...input, values: complete, version: 1 });
    await service.discardDraft(as(employee), form.formId, 2);
    expect(await counts()).toEqual(before);
  });
});

describe("the service's connection", () => {
  it("refuses a client connected as any user but the request user of its database", () => {
    // Only the client's settings are read, so a client signed in as another user is refused
    // before it is ever used.
    const signedInAs = (username: string, source: string) =>
      ({ options: { credentials: { username, source } } }) as never;
    for (const client of [
      signedInAs(userNames.app, db.name),
      signedInAs(userNames.questions, db.name),
      signedInAs(requestsUser, "other_database"),
    ]) {
      expect(() => createRequestService({ client, database: db.name })).toThrow(/request user/);
    }
    expect(() =>
      createRequestService({ client: requestsDb.client, database: db.name }),
    ).not.toThrow();
  });

  it("keeps requestsUser equal to the user setup creates", () => {
    expect(requestsUser).toBe(userNames.requests);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
