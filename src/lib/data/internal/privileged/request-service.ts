import { createHash, randomBytes, randomUUID } from "node:crypto";

import { ObjectId, type Document, type MongoClient } from "mongodb";

import { hasContent, textProblem, type Answers, type Field } from "@/lib/forms/fields";
import { utcDayOf, validateAnswers, wholeForm, type ProblemCode } from "@/lib/forms/validate";

import { formAudiencesFor, matchesForm } from "../audience-match";
import { readDataConfig } from "../config";
import { createMongoClient, errorCodes, isServerError } from "../connection";
import { formLimits } from "../migrations/0023-forms-and-requests";
import { isHrRole } from "../roles";
import type { ActingUser } from "./people-service";
import { currentPeople, userIdPattern } from "./rules";
import { inRequestTransaction, TransactionTimeLimit, type RequestTx } from "./transaction";

/*
 * The writer of drafts and requests, and the only module that reads MONGODB_REQUESTS_URL. Every
 * call is one transaction that first checks the acting member again. A draft is its owner's alone
 * until it is submitted, so saving and discarding one is neither audited nor sent to the outbox. A
 * submit writes the request, its parts, its audit event and its outbox events in one transaction.
 */

/** The request database user, as setup.ts creates it; a data test keeps the two equal. */
export const requestsUser = "hr-requests";

export class RequestServiceError extends Error {
  constructor(
    readonly code:
      | "not_authorized"
      | "invalid_input"
      | "not_found"
      | "form_changed"
      | "conflict"
      | "busy"
      | "rate_limited"
      | "already_decided"
      | "changed"
      | "requester_left"
      | "fresh_code_needed",
    message: string,
    /** For invalid_input: the problem with each field, by key. Never the values given. */
    readonly problems?: Readonly<Record<string, ProblemCode>>,
  ) {
    super(message);
    this.name = "RequestServiceError";
  }
}

const fail = (
  code: RequestServiceError["code"],
  message: string,
  problems?: Record<string, ProblemCode>,
): never => {
  throw new RequestServiceError(code, message, problems);
};

export type Draft = {
  draftId: string;
  formId: string;
  /** The key the page submits the draft with. The owner's alone; a new draft gets a new one. */
  submitKey: string;
  /** The form version the values were last saved on. */
  formVersionId: string;
  /**
   * True when the form has been republished since: the values belong to an older version, so the
   * page shows them on the current one for the member to review before saving or submitting.
   */
  needsReview: boolean;
  values: Answers;
  version: number;
  /** The last counted save: at most uncountedSaveMs before the latest save. */
  updatedAt: Date;
};

/** One of the member's live drafts, as their drafts list shows it. */
export type DraftListing = {
  formId: string;
  slug: string;
  title: string;
  version: number;
  /**
   * False when the form is retired or no longer for this member: the draft can't be opened or
   * submitted, only discarded.
   */
  usable: boolean;
};

export type RequestService = {
  /**
   * The acting member's own draft of a form they may still use, or null. An expired draft, or one
   * of a form that is retired or no longer for this member, is null: the same check as a save.
   */
  myDraft(user: ActingUser, formId: string): Promise<Draft | null>;
  /** The acting member's live drafts, most recently saved first, each marked usable or not. */
  myDrafts(user: ActingUser): Promise<DraftListing[]>;
  /**
   * Saves the acting member's draft of a form they may use, on its current version. `version` is
   * null to start a draft, or the version the member last saw: a newer one is a conflict. A save
   * that creates the draft returns its submit key; later saves keep it, and myDraft gives it too.
   */
  saveDraft(
    user: ActingUser,
    input: { formId: string; formVersionId: string; values: unknown; version: number | null },
  ): Promise<{ draftId: string; version: number; submitKey?: string }>;
  /**
   * Removes the acting member's draft at `version`; an absent draft is already discarded. It makes
   * no form or audience check: a member can always remove their own answers.
   */
  discardDraft(user: ActingUser, formId: string, version: number): Promise<void>;
  /**
   * Submits the acting member's draft of a form: `submitKey` and `version` are the draft's, as the
   * page last saw them. A repeat of a submit that already happened, from this tab or another,
   * answers the same request id and writes nothing. Audited, and announced to the outbox.
   */
  submit(
    user: ActingUser,
    input: { formId: string; submitKey: string; version: number },
    options: { requestId: string },
  ): Promise<{ requestId: string }>;
  /**
   * Approves or rejects the manager step of the request of someone the actor manages now, read in
   * the transaction; never the actor's own. A reject needs a reason; an approval may carry a note.
   * Either is shown to the requester. An actor whose role, read in the transaction, is HR needs
   * `freshCodeChecked`, which only the access layer sets, after checking a recent code: without it
   * the answer is fresh_code_needed and nothing is written.
   */
  decideManagerStep(
    user: ActingUser,
    binding: DecisionBinding,
    options: DecisionOptions & { freshCodeChecked?: boolean },
  ): Promise<{ version: number }>;
  /**
   * Approves or rejects the HR step. The actor is an active HR member who is neither the requester
   * nor whoever decided the manager step. The fresh code is checked by the access layer first. A
   * note is shown to the requester.
   */
  decideHrStep(
    user: ActingUser,
    binding: DecisionBinding,
    options: DecisionOptions,
  ): Promise<{ version: number }>;
  /**
   * The requester withdraws their own pending request, bound to the version their page showed.
   * Anyone else is told there is no such request.
   */
  withdraw(
    user: ActingUser,
    binding: WithdrawBinding,
    options: { requestId: string },
  ): Promise<{ version: number }>;
  /**
   * An HR member moves on a manager step whose requester has no active manager, with a reason
   * shown to the requester. The HR step then needs another HR member.
   */
  skipManagerStep(
    user: ActingUser,
    binding: SkipBinding,
    options: ReasonOptions,
  ): Promise<{ version: number }>;
  /** An HR member closes a pending request that isn't their own, with a reason shown to the requester. */
  closeRequest(
    user: ActingUser,
    binding: CloseBinding,
    options: ReasonOptions,
  ): Promise<{ version: number }>;
};

const dayMs = 86_400_000;
/** How long a draft is kept after its last save. */
export const draftLifetimeMs = 30 * dayMs;
/** Saves this close to the draft's last counted save aren't counted against the daily limit. */
export const uncountedSaveMs = 5_000;
/** Each member's counted draft saves per UTC day. */
export const defaultDailySaveLimit = 200;
/** The most drafts one list reads: one per form, so a bound well above the forms there are. */
export const draftListLimit = 200;
/** Each member's submits per UTC day. */
export const defaultDailySubmitLimit = 20;
/** The note on the manager step skipped for someone with no manager at all. */
export const topOfOrganisationNote = "Top of the organisation: no manager to approve.";
/** How long a daily count is kept: past its day, plus a day. */
const dailyCountMs = 2 * dayMs;
const duplicateRetries = 2;

const objectIdPattern = /^[0-9a-f]{24}$/;
/** A form id as stored, or null when the text isn't one: an unknown id is just not found. */
const idOf = (value: unknown): ObjectId | null =>
  typeof value === "string" && objectIdPattern.test(value) ? new ObjectId(value) : null;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** A daily count's key: a hash of the account, the kind and the UTC day, never a plain id. */
type CountKind = "save" | "submit" | "decide";
const dailyKeyOf = (authUserId: string, kind: CountKind, day: string) =>
  sha256(`${authUserId}:${kind}:${day}`);

const submitKeyPattern = /^[0-9a-f]{32}$/;
/** The HTTP request id the audit event carries, as the audit envelope allows it. */
const httpRequestIdPattern = /^[A-Za-z0-9._:-]{1,100}$/;

type Member = {
  authUserId: string;
  role: string;
  departmentId: string | null;
  personId: unknown;
  /** The person's manager, or null when they have none at all. */
  managerId: unknown;
};

/** The acting member, checked again inside the transaction: active, with a current person. */
async function loadMember(tx: RequestTx, user: ActingUser): Promise<Member> {
  const authUserId = user?.authUserId;
  if (typeof authUserId !== "string" || !userIdPattern.test(authUserId)) {
    return fail("not_authorized", "The acting user id is not a valid account id.");
  }
  const membership = await tx.memberships.findOne(
    { _id: authUserId },
    { projection: { status: 1, role: 1, personId: 1 } },
  );
  if (membership?.status !== "active") {
    return fail("not_authorized", "Only active members may use forms.");
  }
  const person = await tx.people.findOne(
    { _id: membership.personId, ...currentPeople },
    { projection: { departmentId: 1, managerId: 1 } },
  );
  if (!person) return fail("not_authorized", "The acting user has no current person record.");
  return {
    authUserId,
    role: String(membership.role),
    departmentId: person.departmentId ? String(person.departmentId) : null,
    personId: person._id,
    managerId: person.managerId ?? null,
  };
}

/**
 * Whether the member may use a form with these audiences, by the shared form audience rule: "all",
 * their department, "managers" for a manager, "hr" for an HR member. HR have no wildcard here, so
 * nobody can draft a form the reads would hide from them.
 */
function mayUse(member: Member, audiences: readonly string[]): boolean {
  return matchesForm(formAudiencesFor(member), audiences);
}

/**
 * The form and its current version's fields, when the member may use it. A form that is unknown,
 * retired or not for this member is not_found alike, so none can be told apart.
 */
async function usableForm(tx: RequestTx, member: Member, formId: string) {
  return (await findUsableForm(tx, member, formId)) ?? fail("not_found", "No such form.");
}

/** As usableForm, with null for a form the member can't use. */
async function findUsableForm(tx: RequestTx, member: Member, formId: unknown) {
  const id = idOf(formId);
  const form = id
    ? await tx.forms.findOne({ _id: id }, { projection: { status: 1, current: 1 } })
    : null;
  const version =
    form?.status === "active"
      ? await tx.formVersions.findOne(
          { _id: form.current.versionId, formId: id },
          { projection: { audiences: 1, fields: 1, chain: 1, number: 1 } },
        )
      : null;
  if (!form || !version || !mayUse(member, version.audiences as string[])) return null;
  return {
    formId: id!,
    versionId: String(form.current.versionId),
    fields: version.fields as Field[],
    chain: version.chain as StepKind[],
    number: Number(version.number),
  };
}

type StepKind = "manager" | "hr";

/** A new request's steps on `chain`, with the manager step skipped for someone with no manager. */
export function firstSteps(chain: readonly StepKind[], hasManager: boolean) {
  const skipped = chain[0] === "manager" && !hasManager;
  const step = skipped ? 1 : 0;
  const steps = chain.map((kind, index) => ({
    kind,
    state: index < step ? "skipped" : index === step ? "pending" : "waiting",
  }));
  return { steps, step, currentKind: chain[step]!, skipped };
}

/** What a decision is bound to: the request as the decider's page showed it. */
export type DecisionBinding = {
  requestId: string;
  version: number;
  stepIndex: number;
  stepKind: StepKind;
  outcome: "approved" | "rejected";
};

export type DecisionOptions = { note?: string; requestId: string };

/** A withdraw is bound to the request's version alone: it ends whichever step is current. */
export type WithdrawBinding = { requestId: string; version: number };
/** A skip is of the manager step, the first. */
export type SkipBinding = { requestId: string; version: number; stepIndex: 0; stepKind: "manager" };
/** A close is bound to the step the closer's page showed as current. */
export type CloseBinding = {
  requestId: string;
  version: number;
  stepIndex: number;
  stepKind: StepKind;
};
/** A skip or a close needs a reason, which the requester reads. */
export type ReasonOptions = { reason: string; requestId: string };

/** What a call does to a request: a decision of either step, or one of the three endings. */
type Action = "manager" | "hr" | "withdraw" | "skip" | "close";
type Outcome = "approved" | "rejected" | "skipped" | "withdrawn" | "closed";

/** A decided step's outcome, as its step_decided event records it; a withdraw or close is none. */
function stepOutcome(outcome: Outcome): "approved" | "rejected" | "skipped" {
  if (outcome === "withdrawn" || outcome === "closed") {
    throw new Error("A withdraw or close decides no step.");
  }
  return outcome;
}
/** A binding of any action, checked: stepIndex and stepKind are null for a withdraw. */
type Bound = {
  requestId: string;
  version: number;
  stepIndex: number | null;
  stepKind: StepKind | null;
  outcome: Outcome;
};

/**
 * The service's methods by whose request they act on. othersOnly: someone else's request, so the
 * actor's account and person must both differ from the requester's. requesterOnly: only the
 * requester's own. ownOnly: no one's request (drafts, submit and the member's own reads). A test
 * fails when a method is in none of them, so a new action can't skip the rule.
 */
export const othersOnly = Object.freeze([
  "decideManagerStep",
  "decideHrStep",
  "skipManagerStep",
  "closeRequest",
] as const);
export const requesterOnly = Object.freeze(["withdraw"] as const);
export const ownOnly = Object.freeze([
  "myDraft",
  "myDrafts",
  "saveDraft",
  "discardDraft",
  "submit",
] as const);

/** Each member's decisions per UTC day. */
export const defaultDailyDecisionLimit = 500;

const sameId = (a: unknown, b: unknown) => a != null && b != null && String(a) === String(b);

/**
 * Who may decide a manager step: the requester's current manager, when the requester is still a
 * current person and that manager is a current person with an active membership that manages
 * people (role manager or hr). Otherwise null, "no active manager". A leaver's pending request
 * has no manager to decide it: HR closes it. Read in the caller's transaction, so it is the
 * manager at the time of deciding.
 */
export async function managerEligibility(
  tx: RequestTx,
  requesterPersonId: unknown,
): Promise<{ personId: unknown } | null> {
  const requester = await tx.people.findOne(
    { _id: requesterPersonId, ...currentPeople },
    { projection: { managerId: 1 } },
  );
  const managerId = requester?.managerId ?? null;
  if (managerId === null) return null;
  const manager = await tx.people.findOne(
    { _id: managerId, ...currentPeople },
    { projection: { _id: 1 } },
  );
  if (!manager) return null;
  const membership = await tx.memberships.findOne(
    { personId: managerId, status: "active", role: { $in: ["manager", "hr"] } },
    { projection: { _id: 1 } },
  );
  return membership ? { personId: managerId } : null;
}

/**
 * A decision's note: required to reject, optional to approve, plain text within the limit. It is
 * shown to the requester, so it holds only what the decider wrote for them.
 */
function checkedNote(outcome: Outcome, note: unknown): string | null {
  if (note === undefined || note === null || note === "") {
    if (outcome === "rejected") fail("invalid_input", "A reason is needed to reject a request.");
    if (outcome === "skipped" || outcome === "closed") {
      fail("invalid_input", "A reason is needed, and the requester will read it.");
    }
    return null;
  }
  if (typeof note !== "string") return fail("invalid_input", "The note must be text.");
  const text = note.trim();
  if (!hasContent(text) || text.length > formLimits.note) {
    return fail("invalid_input", `The note must be 1 to ${formLimits.note} characters.`);
  }
  // The rule every answer and form string passes: no control, hidden or direction-changing
  // character, and no markup. A note may run over several lines.
  if (textProblem(text, true) !== null) {
    return fail("invalid_input", "The note holds characters that can't be shown.");
  }
  return text;
}

/** The binding of `action`, checked and reduced to the fields that action uses. */
function checkedBinding(action: Action, input: unknown): Bound {
  const binding = (input ?? {}) as Partial<DecisionBinding>;
  const request =
    typeof binding.requestId === "string" &&
    userIdPattern.test(binding.requestId) &&
    Number.isSafeInteger(binding.version) &&
    binding.version! >= 1;
  const step =
    Number.isSafeInteger(binding.stepIndex) &&
    binding.stepIndex! >= 0 &&
    binding.stepIndex! < formLimits.steps;
  const outcome: Outcome | null =
    action === "withdraw"
      ? "withdrawn"
      : action === "skip"
        ? "skipped"
        : action === "close"
          ? "closed"
          : binding.outcome === "approved" || binding.outcome === "rejected"
            ? binding.outcome
            : null;
  const ok =
    request &&
    outcome !== null &&
    (action === "withdraw" ||
      (step &&
        (action === "close"
          ? binding.stepKind === "manager" || binding.stepKind === "hr"
          : action === "skip"
            ? binding.stepIndex === 0 && binding.stepKind === "manager"
            : binding.stepKind === action)));
  if (!ok) fail("invalid_input", "The change is not well formed.");
  return {
    requestId: binding.requestId!,
    version: binding.version!,
    stepIndex: action === "withdraw" ? null : binding.stepIndex!,
    stepKind: action === "withdraw" ? null : binding.stepKind!,
    outcome: outcome!,
  };
}

/**
 * The request's change after `outcome` at its current step, for the conditional update. An
 * approval or a skip moves it on, and an approval of the last step ends it approved; a reject,
 * withdraw or close ends it with that outcome. A skip is never of the last step: it is only of
 * the manager step, which HR always follows.
 */
function afterDecision(request: Document, outcome: Outcome, at: Date) {
  const steps = (request.steps as { kind: StepKind; state: string }[]).map((step) => ({ ...step }));
  const index = Number(request.step);
  steps[index]!.state = outcome;
  const movesOn = outcome === "approved" || outcome === "skipped";
  if (!movesOn || index === steps.length - 1) {
    const state = movesOn ? "approved" : outcome;
    return {
      set: { steps, state, step: null, currentKind: null, updatedAt: at, finalAt: at },
      final: true,
    };
  }
  steps[index + 1]!.state = "pending";
  return {
    set: { steps, step: index + 1, currentKind: steps[index + 1]!.kind, updatedAt: at },
    final: false,
  };
}

/** Problems a draft may keep: a field not yet filled in, or not yet confirmed. */
const unfinished: ReadonlySet<ProblemCode> = new Set(["required", "must_confirm"]);

/**
 * A draft's values. The validator has no draft mode, so a draft drops the problems that only say a
 * field isn't finished (a required field left empty, half of a date range, a box not yet ticked)
 * along with those fields' values. Every other problem refuses the save, so a draft never holds a
 * value a submit would refuse for what it is.
 */
function draftValues(fields: readonly Field[], input: unknown, today: string): Answers {
  // A valid draft has at most one key per field: anything larger is refused before it is walked.
  if (input !== null && typeof input === "object") {
    let keys = 0;
    for (const key in input) {
      if (Object.hasOwn(input, key) && ++keys > fields.length) {
        return fail("invalid_input", "Some answers aren't accepted.", {
          [wholeForm]: "unknown_field",
        });
      }
    }
  }
  const first = validateAnswers(fields, input, today);
  if (first.ok) return first.values;
  const keys = Object.keys(first.problems);
  if (keys.some((key) => key === wholeForm || !unfinished.has(first.problems[key]))) {
    const refused = Object.fromEntries(
      keys
        .filter((key) => !unfinished.has(first.problems[key]))
        .map((key) => [key, first.problems[key]]),
    );
    return fail("invalid_input", "Some answers aren't accepted.", refused);
  }
  const unfinishedKeys = new Set(keys);
  const kept = Object.fromEntries(
    Object.entries(input as Record<string, unknown>).filter(([key]) => !unfinishedKeys.has(key)),
  );
  const optional = fields.map((field) =>
    unfinishedKeys.has(field.key) ? ({ ...field, required: false } as Field) : field,
  );
  const second = validateAnswers(optional, kept, today);
  if (!second.ok) return fail("invalid_input", "Some answers aren't accepted.", second.problems);
  return second.values;
}

/** Refuses a client that is not authenticated as the request user of `database`. */
function assertRequestsClient(client: MongoClient, database: string): void {
  const credentials = client.options?.credentials;
  if (credentials?.username !== requestsUser || credentials.source !== database) {
    throw new Error("The request service must connect as the request user of its database.");
  }
}

type Dependencies = {
  client: MongoClient;
  database: string;
  transactionTimeLimitMs?: number;
  /** The clock; tests move it. */
  now?: () => Date;
  /** Counted draft saves per member per UTC day; tests set a small one. */
  dailySaveLimit?: number;
  /** Submits per member per UTC day; tests set a small one. */
  dailySubmitLimit?: number;
  /** Decisions per member per UTC day; tests set a small one. */
  dailyDecisionLimit?: number;
  /**
   * Test-only: runs inside the submit transaction just before the draft is removed, so a test can
   * force a write conflict there and see the retry leave one of each document. Refused outside
   * tests.
   */
  beforeDraftRemoved?: (draftId: string) => Promise<void>;
  /**
   * Test-only: runs inside a decision's transaction after its checks and its daily count, before
   * the decision and the rest of its writes, so a test can force a write conflict or a failure
   * there. Refused outside tests.
   */
  beforeDecisionWritten?: (requestId: string) => Promise<void>;
  /**
   * Test-only: runs inside a decision's transaction just after the decision itself is inserted,
   * before its note, the request, the audit and the outbox, so a test can fail a half-written
   * decision. It is given one read of the decisions, inside the transaction, so the test can see
   * the insert had happened; it can write nothing. Refused outside tests.
   */
  afterDecisionInserted?: (
    requestId: string,
    decisions: Pick<RequestTx["requestDecisions"], "findOne">,
  ) => Promise<void>;
};

export function createRequestService({
  client,
  database,
  transactionTimeLimitMs,
  now = () => new Date(),
  dailySaveLimit = defaultDailySaveLimit,
  dailySubmitLimit = defaultDailySubmitLimit,
  dailyDecisionLimit = defaultDailyDecisionLimit,
  beforeDraftRemoved,
  beforeDecisionWritten,
  afterDecisionInserted,
}: Dependencies): RequestService {
  assertRequestsClient(client, database);
  // The retry hooks are for tests alone: they are refused outside Vitest, so no application
  // process can run one, and requestService() never passes them.
  if (beforeDraftRemoved && process.env.NODE_ENV !== "test") {
    throw new Error("beforeDraftRemoved is a test hook and is refused outside tests.");
  }
  if (beforeDecisionWritten && process.env.NODE_ENV !== "test") {
    throw new Error("beforeDecisionWritten is a test hook and is refused outside tests.");
  }
  if (afterDecisionInserted && process.env.NODE_ENV !== "test") {
    throw new Error("afterDecisionInserted is a test hook and is refused outside tests.");
  }

  /** One transaction. A duplicate key is passed on as it is, for `retried` to judge. */
  async function transact<T>(work: (tx: RequestTx) => Promise<T>): Promise<T> {
    try {
      return await inRequestTransaction(
        client,
        database,
        work,
        transactionTimeLimitMs === undefined ? {} : { timeLimitMs: transactionTimeLimitMs },
      );
    } catch (error) {
      if (isServerError(error, errorCodes.documentValidationFailure)) {
        fail("invalid_input", "The draft does not match the record's rules.");
      }
      if (error instanceof TransactionTimeLimit) {
        fail("busy", "Many changes are being made at once; try again shortly.");
      }
      throw error;
    }
  }

  /**
   * Runs a transaction again after a duplicate key, which aborts it: the first counted save or
   * submit of the day by two tabs at once, a count already at the limit, two first saves of one
   * draft, or two submits of one draft. `settled`, when given, is asked first for an answer that
   * makes a retry needless (the request a winning submit made). When the count, read afresh, has
   * reached the limit, the call is rate_limited; once the retries run out it is a conflict, so no
   * one under the limit is told they reached it.
   */
  async function retried<T>(
    work: () => Promise<T>,
    limited: () => Promise<boolean>,
    what: string,
    settled?: () => Promise<T | null>,
  ) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        if (!isServerError(error, errorCodes.duplicateKey)) throw error;
        const answer = settled ? await settled() : null;
        if (answer !== null) return answer;
        if (await limited()) fail("rate_limited", `The daily number of ${what} is reached.`);
        if (attempt >= duplicateRetries) fail("conflict", "The draft changed; open it again.");
      }
    }
  }

  /** Whether the member's count of `kind` for today, read afresh, has reached `limit`. */
  async function atLimit(owner: string | null, kind: CountKind, limit: number) {
    if (owner === null) return false;
    const count = await transact((tx) =>
      tx.dailyCounts.findOne(
        { _id: dailyKeyOf(owner, kind, utcDayOf(now())) },
        { projection: { count: 1 } },
      ),
    );
    return Number(count?.count ?? 0) >= limit;
  }

  /** Raises the member's count of `kind` for the UTC day of `at`; at the limit, a duplicate key. */
  async function count(tx: RequestTx, owner: string, kind: CountKind, at: Date) {
    const today = utcDayOf(at);
    const limit = { save: dailySaveLimit, submit: dailySubmitLimit, decide: dailyDecisionLimit }[
      kind
    ];
    await tx.dailyCounts.updateOne(
      { _id: dailyKeyOf(owner, kind, today), count: { $lt: limit } },
      {
        $inc: { count: 1 },
        $setOnInsert: { expiresAt: new Date(Date.parse(`${today}T00:00:00Z`) + dailyCountMs) },
      },
      { upsert: true },
    );
  }

  /**
   * One transaction for a decision of either step, a withdraw, a skip or a close, checked in this
   * order so that nothing tells a viewer more than they may know:
   * 1. the actor again, and the request (none: not_found);
   * 2. an identical repeat by the same actor (same step, outcome and version seen): success, with
   *    no write;
   * 3. whose request: a withdraw only the requester's own (anyone else: not_found); every other
   *    action never the actor's own, by account or by person (a rehire with two accounts);
   * 4. an actor who may not act on this step and didn't: not_found, as a missing request. The
   *    manager step is decided by the requester's manager now; the HR step, a skip and a close
   *    by an HR member;
   * 5. ended, or the step already has its outcome: already_decided; the version, step or kind the
   *    page showed differ: changed;
   * 6. a skip: the requester must still be a current person (a leaver's request is closed, not
   *    skipped: requester_left, which only HR reaches, after the not_found check) with no active
   *    manager (one who has decides: changed); the HR step: not whoever decided the manager step,
   *    by account or by person;
   * 7. the daily limit, counted in the transaction;
   * 8. the decision at the current step (unique on request and step, so a withdraw, a close and a
   *    decision racing each other end with one outcome), its note, the request moved on
   *    conditionally, the step's guards, the audit event and the outbox events.
   * No person, membership or form is written.
   */
  async function act(
    user: ActingUser,
    action: Action,
    input: unknown,
    options: { note?: string; reason?: string; requestId: string; freshCodeChecked?: boolean },
  ): Promise<{ version: number }> {
    const binding = checkedBinding(action, input);
    // A withdraw stores no note, so one passed to it is refused rather than silently dropped.
    if (action === "withdraw" && (options?.note !== undefined || options?.reason !== undefined)) {
      fail("invalid_input", "A withdraw takes no note.");
    }
    const note = checkedNote(
      binding.outcome,
      action === "skip" || action === "close" ? options?.reason : options?.note,
    );
    if (typeof options?.requestId !== "string" || !httpRequestIdPattern.test(options.requestId)) {
      fail("invalid_input", "The HTTP request id is not valid.");
    }
    let actor: string | null = null;

    /** Whether `decision` is this actor's own identical change of the bound step. */
    const identical = (decision: Document | null, authUserId: string) =>
      decision !== null &&
      decision.deciderId === authUserId &&
      decision.outcome === binding.outcome &&
      Number(decision.sawVersion) === binding.version;

    /**
     * The decision this call would collide with: the bound step's, or for a withdraw, which ends
     * whichever step is current, the request's withdraw.
     */
    const earlierDecision = (tx: RequestTx) =>
      tx.requestDecisions.findOne(
        binding.stepIndex === null
          ? { requestId: binding.requestId, outcome: "withdrawn" }
          : { requestId: binding.requestId, stepIndex: binding.stepIndex },
        { projection: { deciderId: 1, deciderPersonId: 1, outcome: 1, sawVersion: 1 } },
      );

    /**
     * After a duplicate key: this actor's identical change is a success; any other decision of
     * the step, or a request that has ended, is already_decided; neither (the duplicate was the
     * daily count's) runs again.
     */
    const settled = () =>
      transact(async (tx) => {
        const member = await loadMember(tx, user);
        const decision = await earlierDecision(tx);
        if (identical(decision, member.authUserId)) return { version: binding.version + 1 };
        const request = await tx.requests.findOne({ _id: binding.requestId });
        if (!decision && request?.state === "pending") return null;
        return fail("already_decided", "This request has already been decided.");
      });

    return retried(
      () =>
        transact(async (tx) => {
          const at = now();
          const member = await loadMember(tx, user);
          actor = member.authUserId;
          const request = await tx.requests.findOne({ _id: binding.requestId });
          if (!request) return fail("not_found", "No such request.");

          // A repeat comes first: it is this actor's own decision, already committed (a second
          // click, a retry after a lost answer, another tab). Checked later, it could be refused
          // for what its own success changed: the request has moved on or ended, so the page's
          // version no longer matches. It tells nobody anything, since only the actor who decided
          // matches it.
          const earlier = await earlierDecision(tx);
          if (identical(earlier, member.authUserId)) return { version: binding.version + 1 };

          const own =
            request.requesterId === member.authUserId ||
            sameId(request.requesterPersonId, member.personId);
          if (action === "withdraw") {
            if (request.requesterId !== member.authUserId) fail("not_found", "No such request.");
          } else if (own) {
            fail("not_authorized", "Nobody decides their own request.");
          }

          const eligible =
            action === "withdraw" ||
            (action === "manager"
              ? // Only on a chain that has a manager step, by the requester's manager now; anyone
                // else, a manager of the requester included, is told there is no such request.
                Array.isArray(request.chain) &&
                request.chain[0] === "manager" &&
                sameId(
                  (await managerEligibility(tx, request.requesterPersonId))?.personId,
                  member.personId,
                )
              : isHrRole(member.role));
          // The decider of this step may still hear "already decided" about their own outcome.
          if (!eligible && earlier?.deciderId !== member.authUserId) {
            fail("not_found", "No such request.");
          }
          // An HR member deciding as the requester's manager needs a recent code, as at every HR
          // change. The access layer checks one when the session says HR; the role read here is the
          // one that counts, so a member made HR since the session was read is asked for a code.
          if (action === "manager" && isHrRole(member.role) && options.freshCodeChecked !== true) {
            fail("fresh_code_needed", "An HR member needs a recent code to decide this step.");
          }

          if (request.state !== "pending" || (earlier && action !== "withdraw")) {
            fail("already_decided", "This request has already been decided.");
          }
          if (
            Number(request.version) !== binding.version ||
            (binding.stepIndex !== null &&
              (Number(request.step) !== binding.stepIndex ||
                request.currentKind !== binding.stepKind))
          ) {
            fail("changed", "The request changed since you opened it.");
          }
          const stepIndex = Number(request.step);
          const stepKind = request.currentKind as StepKind;

          if (action === "skip") {
            // A leaver's request is ended by a close, never moved on to another HR member.
            const requesterNow = await tx.people.findOne(
              { _id: request.requesterPersonId, ...currentPeople },
              { projection: { _id: 1 } },
            );
            if (!requesterNow) {
              fail("requester_left", "The requester has left; close the request instead.");
            }
            if (await managerEligibility(tx, request.requesterPersonId)) {
              fail("changed", "The requester has an active manager, who decides this step.");
            }
          }
          if (action === "hr" && stepIndex > 0) {
            const first = await tx.requestDecisions.findOne(
              { requestId: binding.requestId, stepIndex: 0 },
              { projection: { deciderId: 1, deciderPersonId: 1 } },
            );
            if (
              first &&
              (first.deciderId === member.authUserId ||
                sameId(first.deciderPersonId, member.personId))
            ) {
              fail(
                "not_authorized",
                "The HR step needs someone other than the manager step's decider.",
              );
            }
          }

          await count(tx, member.authUserId, "decide", at);
          await beforeDecisionWritten?.(binding.requestId);

          const decisionId = new ObjectId();
          await tx.requestDecisions.insertOne({
            _id: decisionId,
            requestId: binding.requestId,
            stepIndex,
            stepKind,
            outcome: binding.outcome,
            deciderId: member.authUserId,
            deciderPersonId: member.personId,
            sawVersion: binding.version,
            at,
          });
          await afterDecisionInserted?.(binding.requestId, {
            findOne: (filter, options) => tx.requestDecisions.findOne(filter, options),
          });
          if (note !== null) {
            await tx.requestNotes.insertOne({
              _id: decisionId,
              requestId: binding.requestId,
              note,
            });
          }
          const { set, final } = afterDecision(request, binding.outcome, at);
          const { modifiedCount } = await tx.requests.updateOne(
            { _id: binding.requestId, version: binding.version, step: stepIndex },
            { $set: set, $inc: { version: 1 } },
          );
          if (modifiedCount !== 1) fail("changed", "The request changed since you opened it.");

          // The manager step, decided or skipped, depends on the reporting line and on the
          // manager's membership. A reassignment or termination touches reportingLines, as does a
          // manager's disable or demotion (leaveManagement); every people-service write also ends
          // by touching activePeopleManagers (people-writes-guard.test.ts holds that). Touching
          // both, a change that reaches either conflicts. The HR step and a close depend on
          // the HR member's membership only. A withdraw touches no guard: it reads the requester's
          // own membership, so a withdraw by someone disabled at the same moment may still commit,
          // which is harmless (the request ends withdrawn).
          const guards: ("reportingLines" | "activePeopleManagers")[] =
            action === "manager" || action === "skip"
              ? ["reportingLines", "activePeopleManagers"]
              : action === "withdraw"
                ? []
                : ["activePeopleManagers"];
          if (guards.length > 0) await tx.touchGuards(guards);

          const state = final ? String(set.state) : "pending";
          await tx.auditEvents.insertOne({
            at,
            actor: {
              kind: "person",
              personId: member.personId,
              authUserId: member.authUserId,
              role: member.role,
            },
            action:
              action === "withdraw"
                ? "requests.withdrawn"
                : action === "close"
                  ? "requests.closed"
                  : "requests.step_decided",
            target: { type: "request", id: binding.requestId },
            before: { state: "pending", step: stepIndex, stepKind },
            after: { state, step: set.step, stepKind, outcome: binding.outcome },
            requestId: options.requestId,
          });
          // The outbox is written only beside the unique decision (one outcome per step), and
          // says how the step was decided, so a notice can follow without reading the decision.
          if (action !== "withdraw" && action !== "close") {
            await tx.requestEvents.insertOne({
              _id: new ObjectId(),
              requestRef: binding.requestId,
              kind: "step_decided",
              stepKind,
              outcome: stepOutcome(binding.outcome),
              at,
            });
          }
          if (final) {
            await tx.requestEvents.insertOne({
              _id: new ObjectId(),
              requestRef: binding.requestId,
              kind: state as "approved" | "rejected" | "withdrawn" | "closed",
              at,
            });
          }
          return { version: binding.version + 1 };
        }),
      () => atLimit(actor, "decide", dailyDecisionLimit),
      "decisions",
      settled,
    );
  }

  /** The member's live draft of the form: not expired at `at`. */
  async function liveDraft(tx: RequestTx, authUserId: string, formId: unknown, at: Date) {
    const draft = await tx.requestDrafts.findOne({ ownerId: authUserId, formId });
    return draft && (draft.expiresAt as Date) > at ? draft : null;
  }

  return {
    async myDraft(user, formId) {
      return transact(async (tx) => {
        const member = await loadMember(tx, user);
        const form = await findUsableForm(tx, member, formId);
        if (!form) return null;
        const draft = await liveDraft(tx, member.authUserId, form.formId, now());
        if (!draft) return null;
        return {
          draftId: String(draft._id),
          formId: String(draft.formId),
          submitKey: String(draft.submitKey),
          formVersionId: String(draft.formVersionId),
          needsReview: String(draft.formVersionId) !== form.versionId,
          values: draft.values as Answers,
          version: Number(draft.version),
          updatedAt: draft.updatedAt as Date,
        };
      });
    },

    async myDrafts(user) {
      return transact(async (tx) => {
        const at = now();
        const member = await loadMember(tx, user);
        const drafts = await tx.requestDrafts.findMany(
          { ownerId: member.authUserId, expiresAt: { $gt: at } },
          {
            projection: { formId: 1, version: 1, updatedAt: 1 },
            sort: { updatedAt: -1 },
            limit: draftListLimit,
          },
        );
        const listings: DraftListing[] = [];
        for (const draft of drafts) {
          const form = await tx.forms.findOne(
            { _id: draft.formId },
            { projection: { slug: 1, current: 1 } },
          );
          // A form is never deleted, so a draft always has one; skip it rather than fail if not.
          if (!form) continue;
          const current = await tx.formVersions.findOne(
            { _id: form.current.versionId, formId: form._id },
            { projection: { title: 1 } },
          );
          listings.push({
            formId: String(draft.formId),
            slug: String(form.slug),
            title: String(current?.title ?? ""),
            version: Number(draft.version),
            usable: (await findUsableForm(tx, member, String(draft.formId))) !== null,
          });
        }
        return listings;
      });
    },

    async saveDraft(user, input) {
      const { version } = input;
      if (version !== null && (!Number.isSafeInteger(version) || version < 1)) {
        fail("invalid_input", "The draft version is not a positive whole number.");
      }
      let owner: string | null = null;
      return retried(
        () =>
          transact(async (tx) => {
            const at = now();
            const member = await loadMember(tx, user);
            owner = member.authUserId;
            const form = await usableForm(tx, member, input.formId);
            if (input.formVersionId !== form.versionId) {
              fail("form_changed", "The form has changed; review your answers on the new version.");
            }
            const values = draftValues(form.fields, input.values, utcDayOf(at));
            const existing = await tx.requestDrafts.findOne({
              ownerId: member.authUserId,
              formId: form.formId,
            });
            const live = existing && (existing.expiresAt as Date) > at ? existing : null;
            if ((live ? Number(live.version) : null) !== version) {
              fail("conflict", "The draft changed in another window; open it again.");
            }

            // A save soon after the last counted one isn't counted, so autosave locks no one out.
            // updatedAt moves only on a counted save, so a chain of quick saves can't stay
            // uncounted forever. Every counted save of the day writes one document, so saves at
            // the limit's edge conflict.
            const counted =
              !live || at.getTime() - (live.updatedAt as Date).getTime() >= uncountedSaveMs;
            if (counted) await count(tx, member.authUserId, "save", at);

            const expiresAt = new Date(at.getTime() + draftLifetimeMs);
            if (live) {
              // The values were checked against the current version, so the draft now names it,
              // even when it was last saved on an older one (the page showed it for review).
              const { modifiedCount } = await tx.requestDrafts.updateOne(
                { _id: live._id, version },
                {
                  $set: {
                    values,
                    formVersionId: idOf(form.versionId),
                    expiresAt,
                    ...(counted ? { updatedAt: at } : {}),
                  },
                  $inc: { version: 1 },
                },
              );
              if (modifiedCount !== 1) fail("conflict", "The draft changed; open it again.");
              return { draftId: String(live._id), version: Number(version) + 1 };
            }
            // No draft, or only an expired one, which is replaced in this same write: the TTL's
            // lag never meets the one-draft-per-form key.
            const draftId = randomUUID();
            const fresh = {
              _id: draftId,
              formId: form.formId,
              formVersionId: idOf(form.versionId),
              ownerId: member.authUserId,
              values,
              version: 1,
              submitKey: randomBytes(16).toString("hex"),
              updatedAt: at,
              expiresAt,
            };
            if (existing) {
              const { deletedCount } = await tx.requestDrafts.deleteOne({
                _id: existing._id,
                expiresAt: { $lte: at },
              });
              if (deletedCount !== 1) fail("conflict", "The draft changed; open it again.");
            }
            await tx.requestDrafts.insertOne(fresh);
            return { draftId, version: 1, submitKey: fresh.submitKey };
          }),
        () => atLimit(owner, "save", dailySaveLimit),
        "draft saves",
      );
    },

    async discardDraft(user, formId, version) {
      if (!Number.isSafeInteger(version) || version < 1) {
        fail("invalid_input", "The draft version is not a positive whole number.");
      }
      await transact(async (tx) => {
        const member = await loadMember(tx, user);
        const id = idOf(formId);
        if (!id) return;
        const draft = await liveDraft(tx, member.authUserId, id, now());
        if (!draft) return;
        const { deletedCount } = await tx.requestDrafts.deleteOne({ _id: draft._id, version });
        if (deletedCount !== 1) fail("conflict", "The draft changed in another window.");
      });
    },

    async submit(user, input, options) {
      const { formId, submitKey, version } = input;
      if (typeof submitKey !== "string" || !submitKeyPattern.test(submitKey)) {
        fail("invalid_input", "The submit key is not valid.");
      }
      if (!Number.isSafeInteger(version) || version < 1) {
        fail("invalid_input", "The draft version is not a positive whole number.");
      }
      if (typeof options?.requestId !== "string" || !httpRequestIdPattern.test(options.requestId)) {
        fail("invalid_input", "The HTTP request id is not valid.");
      }
      let requester: string | null = null;

      /** The request this member already made with this key: never another account's. */
      const madeWith = async (tx: RequestTx, authUserId: string) => {
        const found = await tx.requests.findOne(
          { requesterId: authUserId, submitKey },
          { projection: { _id: 1 } },
        );
        return found ? { requestId: String(found._id) } : null;
      };

      return retried(
        () =>
          transact(async (tx) => {
            const at = now();
            const member = await loadMember(tx, user);
            requester = member.authUserId;

            // F3: a submit already made with this key answers its id, whichever tab made it.
            const already = await madeWith(tx, member.authUserId);
            if (already) return already;

            // The form, its audience and the membership are read here, in the transaction.
            const form = await usableForm(tx, member, formId);
            const draft = await liveDraft(tx, member.authUserId, form.formId, at);
            if (!draft || draft.submitKey !== submitKey) return fail("not_found", "No such draft.");
            if (Number(draft.version) !== version) {
              fail("conflict", "The draft changed in another window; review it and submit again.");
            }
            // F4: the draft's own version must be the current one, whatever the page posts. A
            // version stays valid until a newer one is current.
            if (String(draft.formVersionId) !== form.versionId) {
              fail("form_changed", "The form has changed; review your answers on the new version.");
            }
            const checked = validateAnswers(form.fields, draft.values, utcDayOf(at));
            if (!checked.ok) {
              return fail(
                "invalid_input",
                "Some answers need attention before submitting.",
                checked.problems,
              );
            }

            // F17: the daily submit cap, counted in this transaction; at the limit nothing is
            // written.
            await count(tx, member.authUserId, "submit", at);

            const { steps, step, currentKind, skipped } = firstSteps(
              form.chain,
              member.managerId !== null,
            );
            // Only a submit whose outcome depends on the reporting line touches its guard: one
            // whose manager step is skipped because the requester has no manager at all. A
            // manager assigned at the same moment then conflicts, and the retry sees them.
            if (skipped) await tx.touchGuards(["reportingLines"]);

            const requestId = randomUUID();
            const formVersionId = idOf(form.versionId);
            await tx.requestRecords.insertOne({
              _id: requestId,
              formId: form.formId,
              formVersionId,
              formNumber: form.number,
              requesterId: member.authUserId,
              requesterPersonId: member.personId,
              submittedAt: at,
            });
            await tx.requestAnswers.insertOne({ _id: requestId, values: checked.values });
            // The unique {requesterId, submitKey} catches a concurrent submit of one draft (F1).
            await tx.requests.insertOne({
              _id: requestId,
              formId: form.formId,
              formVersionId,
              chain: [...form.chain],
              requesterId: member.authUserId,
              requesterPersonId: member.personId,
              state: "pending",
              step,
              currentKind,
              steps,
              submitKey,
              version: 1,
              submittedAt: at,
              updatedAt: at,
            });
            if (skipped) {
              const decisionId = new ObjectId();
              await tx.requestDecisions.insertOne({
                _id: decisionId,
                requestId,
                stepIndex: 0,
                stepKind: "manager",
                outcome: "skipped",
                deciderId: null,
                deciderPersonId: null,
                sawVersion: 1,
                at,
              });
              await tx.requestNotes.insertOne({
                _id: decisionId,
                requestId,
                note: topOfOrganisationNote,
              });
            }

            await beforeDraftRemoved?.(String(draft._id));
            const { deletedCount } = await tx.requestDrafts.deleteOne({ _id: draft._id, version });
            if (deletedCount !== 1)
              fail("conflict", "The draft changed; review it and submit again.");

            await tx.auditEvents.insertOne({
              at,
              actor: {
                kind: "person",
                personId: member.personId,
                authUserId: member.authUserId,
                role: member.role,
              },
              action: "requests.submitted",
              target: { type: "request", id: requestId },
              before: null,
              after: { state: "pending", step, stepKind: currentKind },
              requestId: options.requestId,
            });
            // The outbox is written only here, beside the unique request: a repeat or a retry
            // either aborts on that key or commits once (F1, F16).
            await tx.requestEvents.insertOne({
              _id: new ObjectId(),
              requestRef: requestId,
              kind: "submitted",
              at,
            });
            if (skipped) {
              // Skipped by the system at submit, not by HR: no one is told it moved to HR.
              await tx.requestEvents.insertOne({
                _id: new ObjectId(),
                requestRef: requestId,
                kind: "step_decided",
                stepKind: "manager",
                outcome: "auto_skipped",
                at,
              });
            }
            return { requestId };
          }),
        () => atLimit(requester, "submit", dailySubmitLimit),
        "submits",
        // After a duplicate key, the submit that won may be this member's own: answer its id.
        async () =>
          requester === null
            ? null
            : transact(async (tx) => madeWith(tx, (await loadMember(tx, user)).authUserId)),
      );
    },

    decideManagerStep: (user, binding, options) => act(user, "manager", binding, options),
    decideHrStep: (user, binding, options) => act(user, "hr", binding, options),
    withdraw: (user, binding, options) => act(user, "withdraw", binding, options),
    skipManagerStep: (user, binding, options) => act(user, "skip", binding, options),
    closeRequest: (user, binding, options) => act(user, "close", binding, options),
  };
}

let shared: RequestService | undefined;

/** The service over the request user's connection, created once per process. */
export function requestService(
  env: Record<string, string | undefined> = process.env,
): RequestService {
  if (!shared) {
    if (!env.MONGODB_REQUESTS_URL) throw new Error("MONGODB_REQUESTS_URL must be set.");
    const { url, database } = readDataConfig({
      MONGODB_URL: env.MONGODB_REQUESTS_URL,
      MONGODB_DATABASE: env.MONGODB_DATABASE,
    });
    shared = createRequestService({ client: createMongoClient(url), database });
  }
  return shared;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
