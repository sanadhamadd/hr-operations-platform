import "server-only";

import { randomUUID } from "node:crypto";

import { ObjectId, type Document } from "mongodb";

import type { Answers, Field } from "@/lib/forms/fields";

import { getDatabase } from "../internal/client";
import { collections } from "../internal/collections";
import { formLimits } from "../internal/migrations/0023-forms-and-requests";
import { assertCapabilities, readAccessData, type Capabilities } from "../internal/policy";
import { accessLog, failureName } from "../internal/privileged/access-log";
import { readTimeLimitMs } from "./read-limits";
import type { MyDecision, RequestState, StepKind, StepState } from "./requests";

/*
 * The approvals reads: the queues of requests waiting on a decision, and one request opened for
 * a decision. Who may read them follows the design's ninth decision: the requester's current
 * manager, for requests waiting on their step or that they decided, and all of HR. A manager sees
 * earlier steps by kind; HR sees who decided. Anyone else gets null, the same as for a missing
 * id, and an empty queue. Each result carries what a decision binds to (version, step index and
 * kind) and the actions the viewer may take; the request service checks every rule again.
 */

const db = () => getDatabase();
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const requestFields = {
  formVersionId: 1,
  state: 1,
  currentKind: 1,
  submittedAt: 1,
  finalAt: 1,
};

/** The titles of these form versions, by version id. */
async function titlesOf(versionIds: ObjectId[]): Promise<Map<string, Document>> {
  if (versionIds.length === 0) return new Map();
  const rows = await readAccessData(() =>
    db()
      .collection(collections.formVersions)
      .find({ _id: { $in: versionIds } }, { projection: { title: 1 }, maxTimeMS: readTimeLimitMs })
      .toArray(),
  );
  return new Map(rows.map((row) => [String(row._id), row]));
}

/** A person as a decider's page names them: their name, or null once anonymised. */
export type PersonName = { given: string; family: string; preferred?: string };

/** One request waiting on a decision, as a queue lists it. */
export type QueuedRequest = {
  id: string;
  formTitle: string;
  requesterName: PersonName | null;
  stepKind: StepKind;
  submittedAt: Date;
  /** HR's queue only, on a manager step: it has no active manager, so HR may move it on. */
  needsManager: boolean;
  /** HR's queue only: the requester has left or was anonymised, so HR closes the request. */
  requesterLeft: boolean;
};

/** A queue, oldest first. `full` says there are more than the page holds. */
export type RequestQueue = { requests: QueuedRequest[]; full: boolean };

/**
 * How a step ended, as a decider sees it. HR sees who decided and every note. A manager sees the
 * step and its outcome, and only the note they wrote: HR's note or reason is for the requester.
 */
export type DecisionShown = MyDecision & { deciderName: PersonName | null };

/** A request opened for a decision, with what this viewer may do with it now. */
export type RequestForDecision = {
  id: string;
  formTitle: string;
  form: { slug: string; number: number };
  requesterName: PersonName | null;
  /** HR only, to link the People page (an address change is applied there). Null for a manager. */
  requesterPersonId: string | null;
  state: RequestState;
  submittedAt: Date;
  finalAt: Date | null;
  /** The binding a decision is made with: the request as this page shows it. */
  version: number;
  stepIndex: number | null;
  stepKind: StepKind | null;
  steps: { kind: StepKind; state: StepState }[];
  fields: Field[];
  answers: Answers | null;
  decisions: DecisionShown[];
  /** HR only: the manager step waits on nobody who may decide it. */
  needsManager: boolean;
  /** HR only, while pending: the requester has left or was anonymised, so HR closes it. */
  requesterLeft: boolean;
  /**
   * What the viewer may do, as the page offers it. The request service checks every rule again
   * in its transaction; these only decide which buttons to show.
   */
  may: { approve: boolean; reject: boolean; skip: boolean; close: boolean };
};

/**
 * A request opened for a decision, with its opening recorded. While the access log can't record
 * it, the answers are withheld (null) and answersHidden says why, apart from a request with no
 * answers; approve and reject are not offered, since a decision reads the answers. Skip and close
 * read none, and stay as they were.
 */
export type OpenedRequest = RequestForDecision & {
  answersHidden: "recording_down" | null;
  /**
   * The request waits on the viewer as the requester's manager. Kept apart from may.approve,
   * which is off while the answers are hidden, so the manager's page still knows whose it is.
   */
  waitingOnViewer: boolean;
};

/** The line logged when answers are withheld: fixed words, never an id or an error's text. */
export const answersHiddenLine =
  "Access recording failed: a request's answers were withheld because the opening could not be logged.";

/** Requests on one page of a queue. */
export const queuePageSize = 50;
/**
 * The manager steps one read of HR's queue checks for "needs a manager", oldest first. The queue
 * reads them a batch at a time, from where the last batch ended, until its page is settled: more
 * than a page of them are stranded, they are past the last on a page of HR steps, or none is left.
 * So none is missed, however many come before it.
 */
export const managerStepScanLimit = 500;

const currentPerson = { employmentStatus: { $ne: "terminated" }, anonymisedAt: { $exists: false } };
const queueFields = { formVersionId: 1, requesterPersonId: 1, currentKind: 1, submittedAt: 1 };
const sameId = (a: unknown, b: unknown) => a != null && b != null && String(a) === String(b);

const toObjectIds = (ids: readonly string[]) =>
  ids.filter((id) => /^[0-9a-f]{24}$/.test(id)).map((id) => new ObjectId(id));

/** Leaves out the viewer's own requests, by account and by person (a rehire has two accounts). */
const notOwnBy = (caps: Capabilities) => ({
  requesterId: { $ne: caps.authUserId },
  ...(caps.personId ? { requesterPersonId: { $nin: toObjectIds([String(caps.personId)]) } } : {}),
});

/**
 * The viewer's direct reports who are current people. directReportIds leaves out terminated
 * people; an anonymised person has left too, by the rule the request service applies, so they
 * are left out here as well.
 */
async function currentReportsOf(caps: Capabilities, without: unknown = null): Promise<ObjectId[]> {
  const reports = toObjectIds(await caps.directReportIds()).filter(
    (report) => !sameId(report, without),
  );
  if (reports.length === 0) return [];
  const rows = await readAccessData(() =>
    db()
      .collection(collections.people)
      .find(
        { _id: { $in: reports }, ...currentPerson },
        { projection: { _id: 1 }, maxTimeMS: readTimeLimitMs },
      )
      .toArray(),
  );
  return rows.map((row) => row._id as ObjectId);
}

/** A stored name, as the three parts a page shows; nothing else stored with it passes on. */
const nameOf = (name: Record<string, unknown>): PersonName => ({
  given: String(name.given ?? ""),
  family: String(name.family ?? ""),
  ...(typeof name.preferred === "string" ? { preferred: name.preferred } : {}),
});

/** The names of these people, by id; an anonymised person has none. */
async function namesOf(personIds: unknown[]): Promise<Map<string, PersonName | null>> {
  if (personIds.length === 0) return new Map();
  const rows = await readAccessData(() =>
    db()
      .collection(collections.people)
      .find(
        { _id: { $in: personIds as ObjectId[] } },
        { projection: { name: 1, anonymisedAt: 1 }, maxTimeMS: readTimeLimitMs },
      )
      .toArray(),
  );
  return new Map(
    rows.map((row) => [
      String(row._id),
      row.anonymisedAt || !row.name ? null : nameOf(row.name as Record<string, unknown>),
    ]),
  );
}

/** Where these requesters stand, by person id: who has left, and whose manager step is stuck. */
type Standing = { needing: Set<string>; left: Set<string> };

/**
 * Of these requesters: `needing`, current people whose manager step waits on nobody (no manager,
 * or one who is no longer a current person with an active manager or HR membership, the rule the
 * request service's managerEligibility applies), so HR may move it on; and `left`, who are no
 * longer current people, so HR closes their requests and never moves them on. Their
 * pending requests stay until HR closes them, and no manager queue lists them, since a manager's
 * direct reports are current people. Read without a transaction, for the flags only.
 */
async function standingOf(requesterPersonIds: unknown[]): Promise<Standing> {
  if (requesterPersonIds.length === 0) return { needing: new Set(), left: new Set() };
  const requesters = await readAccessData(() =>
    db()
      .collection(collections.people)
      .find(
        { _id: { $in: requesterPersonIds as ObjectId[] } },
        {
          projection: { managerId: 1, employmentStatus: 1, anonymisedAt: 1 },
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  const managerIds = [...new Set(requesters.map((row) => row.managerId).filter(Boolean))];
  const [current, active] = managerIds.length
    ? await Promise.all([
        readAccessData(() =>
          db()
            .collection(collections.people)
            .find(
              { _id: { $in: managerIds }, ...currentPerson },
              { projection: { _id: 1 }, maxTimeMS: readTimeLimitMs },
            )
            .toArray(),
        ),
        readAccessData(() =>
          db()
            .collection(collections.memberships)
            .find(
              { personId: { $in: managerIds }, status: "active", role: { $in: ["manager", "hr"] } },
              { projection: { personId: 1 }, hint: "personId_unique", maxTimeMS: readTimeLimitMs },
            )
            .toArray(),
        ),
      ])
    : [[], []];
  const currentIds = new Set(current.map((row) => String(row._id)));
  const activeIds = new Set(active.map((row) => String(row.personId)));
  const eligible = (managerId: unknown) =>
    managerId != null && currentIds.has(String(managerId)) && activeIds.has(String(managerId));
  const ids = (rows: Document[]) => new Set(rows.map((row) => String(row._id)));
  const hasLeft = (row: Document) => row.employmentStatus === "terminated" || !!row.anonymisedAt;
  // A leaver's request is closed by HR, never moved on to the HR step, whoever their manager is.
  return {
    needing: ids(requesters.filter((row) => !hasLeft(row) && !eligible(row.managerId))),
    left: ids(requesters.filter(hasLeft)),
  };
}

/** Both standings together: a requester is in a set if either has them. */
const joined = (a: Standing, b: Standing): Standing => ({
  needing: new Set([...a.needing, ...b.needing]),
  left: new Set([...a.left, ...b.left]),
});

/** The distinct requester person ids of these rows. */
const requestersOf = (rows: Document[]) => [
  ...new Map(rows.map((row) => [String(row.requesterPersonId), row.requesterPersonId])).values(),
];

async function queueOf(rows: Document[], standing: Standing | null): Promise<QueuedRequest[]> {
  const [titles, names] = await Promise.all([
    titlesOf(rows.map((row) => row.formVersionId as ObjectId)),
    namesOf(requestersOf(rows)),
  ]);
  return rows.map((row) => ({
    id: String(row._id),
    formTitle: String(titles.get(String(row.formVersionId))?.title ?? ""),
    requesterName: names.get(String(row.requesterPersonId)) ?? null,
    stepKind: row.currentKind as StepKind,
    submittedAt: row.submittedAt as Date,
    needsManager:
      row.currentKind === "manager" && !!standing?.needing.has(String(row.requesterPersonId)),
    requesterLeft: !!standing?.left.has(String(row.requesterPersonId)),
  }));
}

/**
 * The requests waiting at a manager step for one of the viewer's current direct reports, oldest
 * first. Only a manager or an HR member manages people; anyone else's queue is empty. The request
 * service checks, when they decide, that the requester still reports to them.
 */
export async function managerQueue(caps: Capabilities): Promise<RequestQueue> {
  assertCapabilities(caps);
  if (caps.role !== "manager" && caps.role !== "hr") return { requests: [], full: false };
  const reports = await currentReportsOf(caps, caps.personId);
  if (reports.length === 0) return { requests: [], full: false };
  const rows = await readAccessData(() =>
    db()
      .collection(collections.requests)
      .find(
        {
          currentKind: "manager",
          state: "pending",
          requesterPersonId: { $in: reports },
          requesterId: { $ne: caps.authUserId },
        },
        {
          projection: queueFields,
          sort: { submittedAt: 1, _id: 1 },
          hint: "currentKind_requesterPersonId_submittedAt",
          limit: queuePageSize + 1,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );
  const page = rows.slice(0, queuePageSize);
  return { requests: await queueOf(page, null), full: rows.length > queuePageSize };
}

/**
 * HR's queue, oldest first: requests at the HR step, and the manager steps stranded there, which
 * only HR can end: those that wait on nobody (flagged needsManager, so HR may skip them) and those
 * whose requester has left (flagged requesterLeft, at any step, so HR closes them). With
 * strandedOnly, only those stranded manager steps, both kinds. The viewer's own requests are left out, by account and by person: no one acts on their
 * own request. Anyone outside HR gets an empty queue.
 */
export async function hrQueue(
  caps: Capabilities,
  { strandedOnly = false }: { strandedOnly?: boolean } = {},
): Promise<RequestQueue> {
  assertCapabilities(caps);
  if (!caps.isHr) return { requests: [], full: false };
  const notOwn = { state: "pending", ...notOwnBy(caps) };
  const sort = { submittedAt: 1, _id: 1 } as const;
  /** The next batch of manager steps, oldest first, after this one (from the first with none). */
  const managerStepsAfter = (last: Document | null) =>
    readAccessData(() =>
      db()
        .collection(collections.requests)
        .find(
          {
            currentKind: "manager",
            ...notOwn,
            ...(last
              ? {
                  $or: [
                    { submittedAt: { $gt: last.submittedAt } },
                    { submittedAt: last.submittedAt, _id: { $gt: last._id } },
                  ],
                }
              : {}),
          },
          {
            projection: queueFields,
            sort,
            hint: "currentKind_submittedAt_id",
            limit: managerStepScanLimit,
            maxTimeMS: readTimeLimitMs,
          },
        )
        .toArray(),
    );
  const [atHr, first] = await Promise.all([
    strandedOnly
      ? Promise.resolve([])
      : readAccessData(() =>
          db()
            .collection(collections.requests)
            .find(
              { currentKind: "hr", ...notOwn },
              {
                projection: queueFields,
                sort,
                hint: "currentKind_submittedAt_id",
                limit: queuePageSize + 1,
                maxTimeMS: readTimeLimitMs,
              },
            )
            .toArray(),
        ),
    managerStepsAfter(null),
  ]);
  // With more than a page at the HR step, a manager step after the page's last can't be on the
  // page, and the queue is already full: the batches stop there.
  const after = atHr.length > queuePageSize ? atHr[queuePageSize - 1]!.submittedAt : null;
  let standing = await standingOf(requestersOf([...atHr, ...first]));
  const isStranded = (row: Document) =>
    standing.needing.has(String(row.requesterPersonId)) ||
    standing.left.has(String(row.requesterPersonId));
  const stranded = first.filter(isStranded);
  let batch = first;
  while (
    batch.length === managerStepScanLimit &&
    stranded.length <= queuePageSize &&
    !(after && batch.at(-1)!.submittedAt > after)
  ) {
    batch = await managerStepsAfter(batch.at(-1)!);
    standing = joined(standing, await standingOf(requestersOf(batch)));
    stranded.push(...batch.filter(isStranded));
  }
  // The HR steps and the first batch are read at once, so a request moved on from its manager step
  // between the two can be in both: it is listed once, at the HR step.
  const atHrIds = new Set(atHr.map((row) => String(row._id)));
  const merged = [...atHr, ...stranded.filter((row) => !atHrIds.has(String(row._id)))].sort(
    (a, b) =>
      (a.submittedAt as Date).getTime() - (b.submittedAt as Date).getTime() ||
      String(a._id).localeCompare(String(b._id)),
  );
  const page = merged.slice(0, queuePageSize);
  return { requests: await queueOf(page, standing), full: merged.length > queuePageSize };
}

/**
 * One request opened for a decision, or null when the viewer may not read it: an id that is not a
 * UUID, a missing request, and one that is neither waiting on nor decided by the viewer as the
 * requester's manager, for anyone outside HR. The requester opens their own with getMyRequest.
 * With it, the requester's person, whom the opening is recorded about. Not exported: the decision
 * pages read a request only through openRequestAnswers, which records the opening.
 */
async function readForDecision(
  caps: Capabilities,
  id: unknown,
): Promise<{
  request: RequestForDecision;
  subjectPersonId: string;
  waitingOnViewer: boolean;
} | null> {
  assertCapabilities(caps);
  if (typeof id !== "string" || !uuidPattern.test(id)) return null;
  const managesReports = caps.role === "manager" || caps.role === "hr";
  if (!caps.isHr && !managesReports) return null;
  const row = await readAccessData(() =>
    db()
      .collection(collections.requests)
      .findOne(
        { _id: id as never },
        {
          projection: {
            ...requestFields,
            requesterId: 1,
            requesterPersonId: 1,
            step: 1,
            steps: 1,
            version: 1,
          },
          maxTimeMS: readTimeLimitMs,
        },
      ),
  );
  if (!row) return null;
  const own = row.requesterId === caps.authUserId || sameId(row.requesterPersonId, caps.personId);

  const decisions = await readAccessData(() =>
    db()
      .collection(collections.requestDecisions)
      .find(
        { requestId: id },
        {
          projection: {
            stepIndex: 1,
            stepKind: 1,
            outcome: 1,
            at: 1,
            deciderId: 1,
            deciderPersonId: 1,
          },
          sort: { stepIndex: 1 },
          hint: "requestId_stepIndex",
          // At most one decision per step.
          limit: formLimits.steps,
          maxTimeMS: readTimeLimitMs,
        },
      )
      .toArray(),
  );

  // Outside HR: the requester's current manager, for a request waiting on their step, or one
  // whose manager step they decided. Both are read here, never taken from the page.
  let managerOfRequester = false;
  if (!own && managesReports) {
    const reports = await currentReportsOf(caps);
    managerOfRequester = reports.some((report) => sameId(report, row.requesterPersonId));
  }
  const waitingOnViewer =
    managerOfRequester && row.state === "pending" && row.currentKind === "manager";
  const managerStepBy = decisions.find((decision) => Number(decision.stepIndex) === 0);
  const decidedByViewer =
    !own &&
    managerStepBy?.stepKind === "manager" &&
    (managerStepBy.deciderId === caps.authUserId ||
      sameId(managerStepBy.deciderPersonId, caps.personId));
  if (!caps.isHr && !waitingOnViewer && !decidedByViewer) return null;

  const [version, answers, notes] = await Promise.all([
    readAccessData(() =>
      db()
        .collection(collections.formVersions)
        .findOne(
          { _id: row.formVersionId },
          { projection: { title: 1, number: 1, formId: 1, fields: 1 }, maxTimeMS: readTimeLimitMs },
        ),
    ),
    readAccessData(() =>
      db()
        .collection(collections.requestAnswers)
        .findOne({ _id: id as never }, { projection: { values: 1 }, maxTimeMS: readTimeLimitMs }),
    ),
    readAccessData(() =>
      db()
        .collection(collections.requestNotes)
        .find(
          { requestId: id },
          // At most one note per step.
          {
            projection: { note: 1 },
            hint: "requestId",
            limit: formLimits.steps,
            maxTimeMS: readTimeLimitMs,
          },
        )
        .toArray(),
    ),
  ]);
  const [form, names, standing] = await Promise.all([
    version
      ? readAccessData(() =>
          db()
            .collection(collections.forms)
            .findOne(
              { _id: version.formId },
              { projection: { slug: 1 }, maxTimeMS: readTimeLimitMs },
            ),
        )
      : null,
    namesOf([
      row.requesterPersonId,
      ...(caps.isHr ? decisions.map((decision) => decision.deciderPersonId).filter(Boolean) : []),
    ]),
    caps.isHr && row.state === "pending"
      ? standingOf([row.requesterPersonId])
      : Promise.resolve<Standing>({ needing: new Set(), left: new Set() }),
  ]);
  const noteOf = new Map(notes.map((note) => [String(note._id), String(note.note)]));
  const needsManager =
    row.currentKind === "manager" && standing.needing.has(String(row.requesterPersonId));
  const requesterLeft = standing.left.has(String(row.requesterPersonId));
  const pending = row.state === "pending";
  const decidedManagerStep =
    managerStepBy?.stepKind === "manager" &&
    (managerStepBy.deciderId === caps.authUserId ||
      sameId(managerStepBy.deciderPersonId, caps.personId));

  const decide =
    pending &&
    !own &&
    (row.currentKind === "manager"
      ? waitingOnViewer
      : row.currentKind === "hr" && caps.isHr && !decidedManagerStep);
  const request: RequestForDecision = {
    id: String(row._id),
    formTitle: String(version?.title ?? ""),
    form: { slug: String(form?.slug ?? ""), number: Number(version?.number ?? 0) },
    requesterName: names.get(String(row.requesterPersonId)) ?? null,
    requesterPersonId: caps.isHr ? String(row.requesterPersonId) : null,
    state: row.state as RequestState,
    submittedAt: row.submittedAt as Date,
    finalAt: row.finalAt instanceof Date ? row.finalAt : null,
    version: Number(row.version),
    stepIndex: pending ? Number(row.step) : null,
    stepKind: pending ? (row.currentKind as StepKind) : null,
    steps: (row.steps as { kind: StepKind; state: StepState }[]).map(({ kind, state }) => ({
      kind,
      state,
    })),
    fields: (version?.fields ?? []) as Field[],
    answers: answers ? (answers.values as Answers) : null,
    decisions: decisions.map((decision) => ({
      stepIndex: Number(decision.stepIndex),
      stepKind: decision.stepKind as StepKind,
      outcome: decision.outcome as MyDecision["outcome"],
      at: decision.at as Date,
      // HR reads every note. A manager reads the note they wrote themselves and every outcome,
      // never HR's note or reason, which are written for the requester.
      note:
        caps.isHr ||
        decision.deciderId === caps.authUserId ||
        sameId(decision.deciderPersonId, caps.personId)
          ? (noteOf.get(String(decision._id)) ?? null)
          : null,
      deciderName: caps.isHr ? (names.get(String(decision.deciderPersonId)) ?? null) : null,
    })),
    needsManager,
    requesterLeft,
    may: {
      approve: decide,
      reject: decide,
      skip: pending && !own && caps.isHr && row.currentKind === "manager" && needsManager,
      close: pending && !own && caps.isHr,
    },
  };
  return { request, subjectPersonId: String(row.requesterPersonId), waitingOnViewer };
}

/**
 * Writes the entry for one reading of a request's answers, about the requester; false, with one
 * fixed line and the failure's name logged, when it can't be written in time. The only place this
 * module records: a viewer reaches it only after readForDecision has let them read the request.
 */
async function recordRequestOpening(
  caps: Capabilities,
  { request, subjectPersonId }: { request: RequestForDecision; subjectPersonId: string },
  requestId: string,
): Promise<boolean> {
  try {
    await accessLog().recordAccess(
      { personId: caps.personId, authUserId: caps.authUserId, role: caps.role },
      "request",
      request.id,
      subjectPersonId,
      { requestId },
    );
    return true;
  } catch (error) {
    // The fixed line, and the failure's name alone: never its message, an id or the answers.
    console.error(answersHiddenLine, failureName(error));
    return false;
  }
}

/**
 * The read behind both decision pages, the manager's and HR's: the request as a decider may see
 * it, with the opening recorded in the access log about the requester. It fails closed: when the
 * entry can't be written, the answers and every decision's note or reason are withheld (who
 * decided, the outcome and the date stay), approve and reject aren't offered, and answersHidden
 * tells the page to say so. Null, recording nothing, when the viewer may not read the request.
 */
export async function openRequestAnswers(
  caps: Capabilities,
  id: unknown,
): Promise<OpenedRequest | null> {
  const read = await readForDecision(caps, id);
  if (!read) return null;
  const { request, waitingOnViewer } = read;
  if (await recordRequestOpening(caps, read, randomUUID())) {
    return { ...request, answersHidden: null, waitingOnViewer };
  }
  return {
    ...request,
    waitingOnViewer,
    answers: null,
    decisions: request.decisions.map((decision) => ({ ...decision, note: null })),
    answersHidden: "recording_down",
    may: { ...request.may, approve: false, reject: false },
  };
}

/** How a decision's own reading of the answers went; never the answers themselves. */
export type DecisionRead = { opening: "recorded" | "hidden" | "not_visible" };

/**
 * Before a decision: records that the decider reads the request's answers, under the decision's
 * own request id, only when they may read the request at all, by the same rule as the decision
 * pages. "hidden" when the entry can't be written, and the decision is then refused; "not_visible"
 * records nothing and tells nothing, and the service refuses the decision as it would anyway.
 */
export async function recordDecisionRead(
  caps: Capabilities,
  id: unknown,
  { requestId }: { requestId: string },
): Promise<DecisionRead> {
  const read = await readForDecision(caps, id);
  if (!read) return { opening: "not_visible" };
  return { opening: (await recordRequestOpening(caps, read, requestId)) ? "recorded" : "hidden" };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
