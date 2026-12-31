import type { Db, Document } from "mongodb";

import { collections } from "../collections";
import { requestEventKinds } from "../migrations/0023-forms-and-requests";
import { suggestionEventKinds } from "../migrations/0029-suggestions-and-access-events";
import { currentPeople } from "../privileged/rules";
import { UnknownKindError, type Outbox, type Rule, type WantedNotice } from "./notifier";

/*
 * Who is told of each outbox event, read from current data when the event is processed.
 *
 * - A submit whose chain starts with the manager step: the requester's current manager, while the
 *   request still waits at that step. No active manager, or an HR-only chain: nobody (the HR
 *   queue shows "needs a manager").
 * - A manager step approved, or skipped by HR: the requester, "moved to HR". Rejected: nobody here,
 *   since the rejected event tells them; skipped at submit (auto_skipped), or an event written
 *   before outcomes existed: nobody.
 * - Approved, rejected, closed: the requester. Withdrawn: nobody, as they did it.
 * - An answered question group: each asker, keyed by the FAQ, so one person in several groups
 *   answered by one FAQ is told once.
 * - A decided suggestion: its suggester, named on the event, so no suggestion is read.
 *
 * In every case only an active account of a current person is told, whatever its role, so HR
 * staff hear as employees and managers do. A requester is found by account, so a rehired
 * person's earlier account hears nothing new. A kind not handled here is an unknown kind.
 *
 * Reads take only what they decide on: on people, managerId and employmentStatus; on memberships
 * (keyed by the account), the person; on requests, the chain, the place, and the requester.
 */

/** Every kind of every outbox, and whether it has a recipient; a test holds this complete. */
export const kindsTold: Record<Outbox, Record<string, "told" | "nobody">> = {
  requestEvents: {
    submitted: "told",
    step_decided: "told",
    approved: "told",
    rejected: "told",
    withdrawn: "nobody",
    closed: "told",
  } satisfies Record<(typeof requestEventKinds)[number], "told" | "nobody">,
  questionEvents: { group_answered: "told" },
  suggestionEvents: {
    approved: "told",
    rejected: "told",
  } satisfies Record<(typeof suggestionEventKinds)[number], "told" | "nobody">,
};

/** Of `authUserIds`, those of active accounts whose person is current. */
export async function activeAccounts(db: Db, authUserIds: string[]): Promise<Set<string>> {
  if (authUserIds.length === 0) return new Set();
  const members = await db
    .collection<Document>(collections.memberships)
    .find(
      { _id: { $in: authUserIds as never[] }, status: "active" },
      { projection: { personId: 1 } },
    )
    .toArray();
  const current = new Set(
    (
      await db
        .collection<Document>(collections.people)
        .find(
          { _id: { $in: members.map((member) => member.personId) }, ...currentPeople },
          { projection: { employmentStatus: 1 } },
        )
        .toArray()
    ).map((person) => String(person._id)),
  );
  return new Set(
    members
      .filter((member) => current.has(String(member.personId)))
      .map((member) => String(member._id)),
  );
}

/** The account of the requester's current manager, if they have one who may decide. */
async function managerAccount(db: Db, requesterPersonId: unknown): Promise<string | null> {
  const people = db.collection<Document>(collections.people);
  const requester = await people.findOne(
    { _id: requesterPersonId as never, ...currentPeople },
    { projection: { managerId: 1 } },
  );
  if (!requester?.managerId) return null;
  const manager = await people.findOne(
    { _id: requester.managerId, ...currentPeople },
    { projection: { employmentStatus: 1 } },
  );
  if (!manager) return null;
  const membership = await db
    .collection<Document>(collections.memberships)
    .findOne(
      { personId: requester.managerId, status: "active", role: { $in: ["manager", "hr"] } },
      { projection: { _id: 1 } },
    );
  return membership ? String(membership._id) : null;
}

const requestNotice = (
  recipientId: string,
  kind: WantedNotice["kind"],
  event: Document,
): WantedNotice => ({
  recipientId,
  kind,
  ref: { type: "request", id: event.requestRef },
  key: String(event._id),
});

const requestRule: Rule = async (event, db) => {
  if (!Object.hasOwn(kindsTold.requestEvents, String(event.kind))) throw new UnknownKindError();
  if (kindsTold.requestEvents[String(event.kind)] === "nobody") return [];
  // A step decided tells the requester only that the manager step let it through to HR. The HR
  // step's own step_decided tells nobody: the approved, rejected or closed event written in the
  // same transaction tells them, and a second notice would say the same thing twice.
  if (
    event.kind === "step_decided" &&
    !(event.stepKind === "manager" && ["approved", "skipped"].includes(String(event.outcome)))
  ) {
    return [];
  }
  const request = await db
    .collection<Document>(collections.requests)
    .findOne(
      { _id: event.requestRef },
      { projection: { chain: 1, state: 1, currentKind: 1, requesterId: 1, requesterPersonId: 1 } },
    );
  if (!request) return [];
  if (event.kind === "submitted") {
    const waitsForManager =
      request.chain?.[0] === "manager" &&
      request.state === "pending" &&
      request.currentKind === "manager";
    if (!waitsForManager) return [];
    const manager = await managerAccount(db, request.requesterPersonId);
    return manager ? [requestNotice(manager, "request.waiting", event)] : [];
  }
  const requester = String(request.requesterId);
  if (!(await activeAccounts(db, [requester])).has(requester)) return [];
  const kind =
    event.kind === "step_decided"
      ? "request.moved_to_hr"
      : (`request.${String(event.kind)}` as WantedNotice["kind"]);
  return [requestNotice(requester, kind, event)];
};

const questionRule: Rule = async (event, db) => {
  if (event.kind !== "group_answered") throw new UnknownKindError();
  const askers = (event.askers as string[]).map(String);
  const active = await activeAccounts(db, askers);
  return askers
    .filter((asker) => active.has(asker))
    .map((recipientId) => ({
      recipientId,
      kind: "question.answered" as const,
      ref: { type: "faq" as const, id: event.faqRef },
      key: String(event.faqRef),
    }));
};

const suggestionRule: Rule = async (event, db) => {
  if (!Object.hasOwn(kindsTold.suggestionEvents, String(event.kind))) throw new UnknownKindError();
  const suggester = String(event.suggesterId);
  if (!(await activeAccounts(db, [suggester])).has(suggester)) return [];
  return [
    {
      recipientId: suggester,
      kind: `suggestion.${String(event.kind)}` as WantedNotice["kind"],
      ref: { type: "suggestion", id: event.suggestionRef },
      key: String(event._id),
    },
  ];
};

/** The rules the notifier runs, one per outbox. */
export const noticeRules: Record<Outbox, Rule> = {
  requestEvents: requestRule,
  questionEvents: questionRule,
  suggestionEvents: suggestionRule,
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
