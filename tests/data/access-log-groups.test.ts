import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The data modules are server-only; outside Next.js the marker package would throw. vi.mock is
// hoisted above the imports.
vi.mock("server-only", () => ({}));

import {
  groupMemberLimit,
  groupQuestionLimit,
  openGroupQuestions,
  questionGroups,
  wordsHiddenLine,
} from "@/lib/data/access/questions";
import { collections } from "@/lib/data/internal/collections";
import type { Db, Document } from "@/lib/data/internal/connection";
import type { Capabilities } from "@/lib/data/internal/policy";
import { accessLogRole } from "@/lib/data/internal/security/roles";
import { userNames } from "@/lib/data/internal/setup";

import { addMember, addOrg, capsFor, sessionFor, useAppDatabase } from "./access/fixtures";
import type { TestDatabase } from "./support";

/*
 * The access log on a question group's words: HR's opening records one entry with the group as
 * its ref and no subject, and shows each kept wording once, alphabetically, at most 200, never who
 * asked; a group the inbox shows as under five shows its representative alone. A resolved group is
 * read and recorded the same way. While the entry can't be written, every word is withheld and the
 * page is told why.
 */

const day = 86_400_000;
let db: TestDatabase;
let root: Db;
let hr: Capabilities;
let manager: Capabilities;
let hrMember: { authUserId: string; person: Document };
let askerId: string;

/** The words of a group's `index`th question: numbered, so their alphabetical order is their own. */
const numbered = (index: number) => `Question ${String(index + 1).padStart(3, "0")}`;

/**
 * A group of `count` questions asked a minute apart, oldest first, each with kept words; its
 * stored count is `count` unless `stored` is given.
 */
async function groupOf(
  count: number,
  state: "open" | "resolved" = "open",
  {
    wording = numbered,
    stored = count,
  }: { wording?: (index: number) => string; stored?: number } = {},
) {
  const groupId = randomUUID();
  const start = Date.now() - 30 * day;
  const ids = Array.from({ length: count }, () => randomUUID());
  const askedOn = (index: number) => new Date(start + index * 60_000);
  await root.collection(collections.questions).insertMany(
    ids.map((id, index) => ({
      _id: id as never,
      askedOn: askedOn(index),
      outcome: "not_answered",
      groupId,
    })),
  );
  await root.collection(collections.questionTexts).insertMany(
    ids.map((id, index) => ({
      _id: id as never,
      askedBy: askerId,
      text: wording(index),
      askedOn: askedOn(index),
      expiresAt: new Date(Date.now() + 30 * day),
    })),
  );
  await root.collection(collections.questionGroups).insertOne({
    _id: groupId as never,
    state,
    count: stored,
    representativeId: ids[0],
    createdOn: askedOn(0),
    updatedOn: askedOn(count - 1),
    ...(state === "resolved" ? { resolvedAt: new Date(), resolvedBy: hrMember.authUserId } : {}),
  });
  return { groupId, ids };
}

const entriesFor = (groupId: string) =>
  root.collection<Document>(collections.accessEvents).find({ ref: groupId }).toArray();

async function withRecordingDown<T>(work: () => Promise<T>): Promise<T> {
  const role = [{ role: accessLogRole.name, db: db.name }];
  await root.command({ revokeRolesFromUser: userNames.accessLog, roles: role });
  try {
    return await work();
  } finally {
    await root.command({ grantRolesToUser: userNames.accessLog, roles: role });
  }
}

beforeAll(async () => {
  ({ db, root } = await useAppDatabase(import.meta.url));
  const org = await addOrg(root);
  hrMember = await addMember(root, org, { role: "hr", permissions: [] });
  const boss = await addMember(root, org, { role: "manager" });
  askerId = (await addMember(root, org)).authUserId;
  hr = await capsFor(sessionFor(hrMember.authUserId));
  manager = await capsFor(sessionFor(boss.authUserId));
}, 180_000);

afterAll(async () => {
  await db?.drop();
});

describe("opening a question group's words", () => {
  it("records one entry per opening with the group as ref and no subject, never who asked", async () => {
    const { groupId } = await groupOf(5);
    const opened = await openGroupQuestions(hr, groupId);
    expect(opened).toEqual({
      id: groupId,
      open: true,
      createdOn: expect.any(Date),
      representative: "Question 001",
      questions: [0, 1, 2, 3, 4].map(numbered),
      more: false,
      few: false,
      wordsHidden: null,
    });
    expect(JSON.stringify(opened)).not.toContain(askerId);
    await openGroupQuestions(hr, groupId);

    const entries = await entriesFor(groupId);
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.what).toBe("question_group");
      expect(entry.subjectPersonId).toBeNull();
      expect(entry.viewer.authUserId).toBe(hrMember.authUserId);
    }
  });

  it("is HR's alone, and records nothing for a malformed or missing group", async () => {
    const { groupId } = await groupOf(1);
    await expect(openGroupQuestions(manager, groupId)).rejects.toMatchObject({
      name: "ReadRefused",
    });
    expect(await openGroupQuestions(hr, "not-a-group")).toBeNull();
    const missing = randomUUID();
    expect(await openGroupQuestions(hr, missing)).toBeNull();
    expect(await entriesFor(groupId)).toEqual([]);
    expect(await entriesFor(missing)).toEqual([]);
  });

  it("shows exactly 200 wordings without more, and 200 of 201 with more", async () => {
    expect(groupQuestionLimit).toBe(200);
    const full = await openGroupQuestions(hr, (await groupOf(200)).groupId);
    expect(full?.questions).toHaveLength(200);
    expect(full?.more).toBe(false);

    const over = await openGroupQuestions(hr, (await groupOf(201)).groupId);
    expect(over?.questions).toHaveLength(200);
    expect(over?.questions?.[0]).toBe("Question 001");
    expect(over?.questions?.[199]).toBe("Question 200");
    expect(over?.more).toBe(true);
  });

  it("gives a group the inbox shows as under five its representative alone, by the inbox's figure", async () => {
    for (const count of [1, 4]) {
      const { groupId } = await groupOf(count);
      const opened = await openGroupQuestions(hr, groupId);
      expect(opened, `${count}`).toMatchObject({
        representative: "Question 001",
        questions: null,
        more: false,
        few: true,
        wordsHidden: null,
      });
      expect(JSON.stringify(opened)).not.toContain("Question 002");
      // Recorded all the same.
      expect(await entriesFor(groupId)).toHaveLength(1);
    }
    const five = await openGroupQuestions(hr, (await groupOf(5)).groupId);
    expect(five).toMatchObject({ few: false, questions: [0, 1, 2, 3, 4].map(numbered) });

    // The stored count decides, as in the inbox, not the questions found.
    const counted = [
      await groupOf(6, "open", { stored: 4 }),
      await groupOf(3, "open", { stored: 5 }),
    ];
    for (const { groupId } of counted) {
      const [listed] = await questionGroups(hr, { id: groupId });
      const opened = await openGroupQuestions(hr, groupId);
      expect(opened?.few, groupId).toBe(listed?.countBand === "under_5");
    }
    expect((await openGroupQuestions(hr, counted[0]!.groupId))?.questions).toBeNull();
    expect((await openGroupQuestions(hr, counted[1]!.groupId))?.questions).toEqual(
      [0, 1, 2].map(numbered),
    );
  });

  it("shows each wording once, alphabetically, whatever the order or number of askings", async () => {
    const asked = ["Where is my payslip?", "Can I carry over leave?", "Where is my payslip?"];
    const { groupId } = await groupOf(9, "open", { wording: (index) => asked[index % 3]! });
    const opened = await openGroupQuestions(hr, groupId);
    expect(opened?.questions).toEqual(["Can I carry over leave?", "Where is my payslip?"]);
    expect(opened?.more).toBe(false);
    expect(opened?.few).toBe(false);
  });

  it("sets more when the group has questions past the ones looked through", async () => {
    expect(groupMemberLimit).toBe(2_000);
    const { groupId } = await groupOf(6);
    const capped = await openGroupQuestions(hr, groupId, { memberLimit: 5 });
    expect(capped?.questions).toEqual([0, 1, 2, 3, 4].map(numbered));
    expect(capped?.more).toBe(true);
    // Exactly at the limit: nothing past it, so no more.
    const exact = await openGroupQuestions(hr, groupId, { memberLimit: 6 });
    expect(exact?.questions).toHaveLength(6);
    expect(exact?.more).toBe(false);
    // A limit can only be lowered.
    expect((await openGroupQuestions(hr, groupId, { memberLimit: 1e9 }))?.more).toBe(false);
  });

  it("reads and records a resolved group's remaining words the same way", async () => {
    const { groupId } = await groupOf(5, "resolved");
    const opened = await openGroupQuestions(hr, groupId);
    expect(opened?.open).toBe(false);
    expect(opened?.questions).toEqual([0, 1, 2, 3, 4].map(numbered));
    expect(await entriesFor(groupId)).toHaveLength(1);
  });

  it("leaves out a question whose words are gone or expired, never as an empty line", async () => {
    const { groupId, ids } = await groupOf(6);
    await root.collection(collections.questionTexts).deleteOne({ _id: ids[1] as never });
    await root
      .collection(collections.questionTexts)
      .updateOne({ _id: ids[2] as never }, { $set: { expiresAt: new Date(Date.now() - 1_000) } });
    const opened = await openGroupQuestions(hr, groupId);
    expect(opened?.questions).toEqual([0, 3, 4, 5].map(numbered));
    expect(opened?.questions?.every((words) => words.trim() !== "")).toBe(true);
    expect(opened?.more).toBe(false);
  });
});

describe("while access recording is down", () => {
  it("withholds every word, says why, logs a fixed line, and records nothing", async () => {
    const { groupId } = await groupOf(5);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const opened = await withRecordingDown(() => openGroupQuestions(hr, groupId));
      expect(opened).toEqual({
        id: groupId,
        open: true,
        createdOn: expect.any(Date),
        representative: null,
        questions: null,
        more: false,
        few: false,
        wordsHidden: "recording_down",
      });
      expect(logged.mock.calls).toEqual([[wordsHiddenLine, "MongoServerError"]]);
    } finally {
      logged.mockRestore();
    }
    expect(await entriesFor(groupId)).toEqual([]);
    // A small group, hidden, says nothing of its size either.
    const small = (await groupOf(2)).groupId;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await withRecordingDown(() => openGroupQuestions(hr, small))).toMatchObject({
        few: false,
        questions: null,
        representative: null,
      });
    } finally {
      quiet.mockRestore();
    }
    // Recording resumes once the entry can be written again.
    expect((await openGroupQuestions(hr, groupId))?.wordsHidden).toBeNull();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
