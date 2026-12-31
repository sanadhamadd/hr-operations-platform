import type {
  ClientSession,
  Collection,
  CountDocumentsOptions,
  Db,
  Document,
  Filter,
  FindOneAndUpdateOptions,
  FindOptions,
  InsertOneOptions,
  MongoClient,
  ObjectId,
  Sort,
  UpdateFilter,
  UpdateOptions,
  UpdateResult,
  WithId,
} from "mongodb";

import { collections, orgGuardIds, passwordExpiryUseId } from "../collections";

export type OrgGuardId = (typeof orgGuardIds)[number];

/** The most documents one findMany call may return. */
export const maxFindManyLimit = 1_000;

type NoSession<T> = Omit<T, "session">;

/**
 * A stored document whose _id may be of any type: people use ObjectIds, memberships the Supabase
 * user id string. The driver's default typing would allow ObjectIds only, and `unknown` collapses
 * its filter types to `never`, so `any` is the type that works here.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type StoredDocument = { _id?: any } & Document;

/**
 * A collection bound to the transaction's session. It returns documents and plain result objects
 * only, never a cursor, collection or database, so nothing reachable from it can run a query
 * outside the transaction. Any session the caller passes is replaced by the transaction's.
 */
export type Handle = {
  findOne(
    filter: Filter<StoredDocument>,
    options?: NoSession<FindOptions>,
  ): Promise<WithId<StoredDocument> | null>;
  findMany(
    filter: Filter<StoredDocument>,
    options: { limit: number; projection?: Document; sort?: Sort },
  ): Promise<WithId<StoredDocument>[]>;
  countDocuments(
    filter: Filter<StoredDocument>,
    options?: NoSession<CountDocumentsOptions>,
  ): Promise<number>;
  insertOne(
    document: Document,
    options?: NoSession<InsertOneOptions>,
  ): Promise<{ acknowledged: boolean; insertedId: unknown }>;
  updateOne(
    filter: Filter<StoredDocument>,
    update: UpdateFilter<StoredDocument>,
    options?: NoSession<UpdateOptions>,
  ): Promise<UpdateResult>;
  updateMany(
    filter: Filter<StoredDocument>,
    update: UpdateFilter<StoredDocument>,
    options?: NoSession<UpdateOptions>,
  ): Promise<UpdateResult>;
  findOneAndUpdate(
    filter: Filter<StoredDocument>,
    update: UpdateFilter<StoredDocument>,
    options?: NoSession<Omit<FindOneAndUpdateOptions, "includeResultMetadata">>,
  ): Promise<WithId<StoredDocument> | null>;
};

/** What a transaction's callback receives, and all it receives. */
/** A read-only view of a collection the transaction may consult but never write. */
export type ReadHandle = Pick<Handle, "findOne" | "findMany" | "countDocuments">;

export type Tx = {
  people: Handle;
  memberships: Handle;
  auditEvents: Handle;
  departments: Handle;
  locations: Handle;
  /** Who holds people.manage. Only the command-line provisioner writes it, so it is read-only here. */
  permissions: ReadHandle;
  /**
   * Advances each guard's version. Every transaction that could break an organisation-wide
   * invariant must touch its guard: two such transactions then write the same document, so the
   * second conflicts and is retried on a fresh snapshot, where its invariant check sees the first.
   * Guards are seeded by migration and never created here; a missing guard is an error.
   */
  touchGuards(names: readonly OrgGuardId[]): Promise<void>;
};

/** The people service's context: the shared handles and its one write about password expiry. */
export type PeopleTx = Tx & {
  /**
   * Records that the password expiry with deadline `expiresAt` was used for `userId`, by inserting
   * its use record. The record's _id is unique, so a second use of the same expiry fails with a
   * duplicate key, here or when the transaction is retried. It only inserts: the trust registry is
   * not reachable from this context at all.
   */
  recordPasswordExpiryUse(userId: string, expiresAt: Date, usedAt: Date): Promise<void>;
  /**
   * Spends an enrolment grant by inserting its use record. The record's _id is the grant's, so a
   * second use of one grant fails with a duplicate key. It only inserts; the grants themselves are
   * not reachable from this context.
   */
  recordEnrolmentGrantUse(use: EnrolmentGrantUse): Promise<void>;
};

/** One use of an enrolment grant, as migration 26 stores it. */
export type EnrolmentGrantUse = {
  _id: ObjectId;
  authUserId: string;
  factorId: string;
  usedAt: Date;
};

/**
 * The provisioner's transaction context: the same handles, except that permissions is writable,
 * plus the factor trust registry and the enrolment grants. Only the command-line provisioner
 * receives it (a scan in transaction.test.ts), so grants and trusted factors change only from the
 * command line.
 */
export type ProvisionerTx = Omit<Tx, "permissions"> & {
  permissions: Handle;
  factorTrust: Handle;
  /** Read and inserted, never changed: a newer grant replaces an older one. */
  enrolmentGrants: AppendHandle;
  /** Read only, as context for confirm-enrolment; a use is written by the people service alone. */
  enrolmentGrantUses: ReadHandle;
};

/** A collection the transaction may append to and read, but never change. */
export type AppendHandle = Pick<Handle, "findOne" | "findMany" | "insertOne">;

/**
 * The content service's context: policies and FAQs are writable; published policy versions, FAQ
 * versions, audit events and the outbox can only be appended to; the acting user's membership and
 * person, and the departments, are read-only. It has no guard to touch and no people or membership
 * write, and the database role behind it grants no more.
 */
export type ContentTx = {
  memberships: ReadHandle;
  people: ReadHandle;
  departments: ReadHandle;
  policies: Handle;
  policyVersions: AppendHandle;
  faqs: Handle;
  faqVersions: AppendHandle;
  /** Read only, to check that an FAQ's linked form is an active form. */
  forms: Pick<Handle, "findOne">;
  auditEvents: Pick<Handle, "insertOne">;
  contentEvents: Pick<Handle, "insertOne">;
  /**
   * For answering a question group with an FAQ: the group is read and resolved, its open key read
   * and deleted (the only removal), its questions and their askers' words read, and the askers to
   * tell appended to the question outbox.
   */
  questionGroups: Pick<Handle, "findOne" | "updateOne">;
  openKeys: Pick<Handle, "findOne"> & {
    deleteOne(filter: Filter<StoredDocument>): Promise<{ deletedCount: number }>;
  };
  questions: Pick<Handle, "findMany">;
  questionTexts: Pick<Handle, "findMany">;
  questionEvents: Pick<Handle, "insertOne">;
  /**
   * For deciding an FAQ suggestion: the outline is read and updated (the decision), its words
   * only updated (HR's note; the decision never reads the suggester's words), a withdrawal only
   * read, and the suggester appended to the suggestion outbox. Nothing about a suggestion is
   * inserted or removed here.
   */
  faqSuggestions: Pick<Handle, "findOne" | "updateOne">;
  faqSuggestionTexts: Pick<Handle, "updateOne">;
  faqSuggestionWithdrawals: Pick<Handle, "findOne">;
  suggestionEvents: Pick<Handle, "insertOne">;
};

/**
 * The question service's context. Questions and groups are writable; a question's words can only
 * be inserted and read; open keys can be inserted, read and deleted (a resolved group's key);
 * the daily counts can be read and updated, upserts included; a question's vector can only be
 * inserted; audit events are append-only; the acting user's membership and person are read-only.
 * There is no other removal, so words, askers and vectors leave only by the TTL.
 */
export type QuestionTx = {
  memberships: ReadHandle;
  people: ReadHandle;
  questions: Handle;
  questionTexts: AppendHandle;
  questionGroups: Handle;
  openKeys: Pick<Handle, "findOne" | "insertOne"> & {
    deleteOne(filter: Filter<StoredDocument>): Promise<{ deletedCount: number }>;
  };
  dailyAsks: Pick<Handle, "findOne" | "updateOne">;
  questionVectors: Pick<Handle, "insertOne">;
  auditEvents: Pick<Handle, "insertOne">;
};

/**
 * The suggestion service's context. FAQs, the acting user's membership and person are read-only;
 * outlines and withdrawals can be read and inserted, never changed, so a decision can't be forged;
 * a suggestion's words can only be inserted, never read back; the suggestion counter can be read
 * and updated, upserts included; audit events are append-only. There is no removal.
 */
export type SuggestionTx = {
  memberships: ReadHandle;
  people: ReadHandle;
  faqs: Pick<Handle, "findOne">;
  faqSuggestions: AppendHandle;
  faqSuggestionTexts: Pick<Handle, "insertOne">;
  faqSuggestionWithdrawals: AppendHandle;
  suggestionCounts: Pick<Handle, "findOne" | "updateOne">;
  auditEvents: Pick<Handle, "insertOne">;
};

/**
 * The request service's context: drafts and daily counts to write, forms and members to read, and
 * a request's parts, its audit event and its outbox events to insert. The parts are insert-only,
 * as the role is; the guards are touched, never read or created.
 */
export type RequestTx = {
  memberships: ReadHandle;
  people: ReadHandle;
  forms: ReadHandle;
  formVersions: ReadHandle;
  requestDrafts: Pick<Handle, "findOne" | "findMany" | "insertOne" | "updateOne"> & {
    deleteOne(filter: Filter<StoredDocument>): Promise<{ deletedCount: number }>;
  };
  dailyCounts: Pick<Handle, "findOne" | "updateOne">;
  requests: Pick<Handle, "findOne" | "insertOne" | "updateOne">;
  requestRecords: Pick<Handle, "insertOne">;
  requestAnswers: Pick<Handle, "insertOne">;
  requestDecisions: Pick<Handle, "findOne" | "insertOne">;
  requestNotes: Pick<Handle, "insertOne">;
  requestEvents: Pick<Handle, "insertOne">;
  auditEvents: Pick<Handle, "insertOne">;
  touchGuards(names: readonly OrgGuardId[]): Promise<void>;
};

/**
 * The form publisher's context: forms can be read, inserted and updated (never removed); versions
 * and audit events can only be appended; departments are read-only, to check a form's audiences.
 * It reads nothing else, as the hr-forms role grants nothing else.
 */
export type FormTx = {
  forms: Pick<Handle, "findOne" | "insertOne" | "updateOne">;
  formVersions: Pick<Handle, "findOne" | "insertOne">;
  auditEvents: Pick<Handle, "insertOne">;
  departments: Pick<Handle, "findOne">;
};

function bind(
  collection: Collection<StoredDocument>,
  session: ClientSession,
  assertOpen: () => void,
): Handle {
  // Every call first checks that its attempt is still open, so a callback that outlives its
  // attempt (abandoned at the time limit, or replaced by a retry) can no longer write.
  return Object.freeze({
    findOne: async (filter, options) => {
      assertOpen();
      return collection.findOne(filter, { ...options, session });
    },
    findMany: async (filter, options) => {
      assertOpen();
      const { limit, projection, sort } = options ?? {};
      if (!Number.isInteger(limit) || limit < 1 || limit > maxFindManyLimit) {
        throw new Error(`findMany needs a limit between 1 and ${maxFindManyLimit}.`);
      }
      return collection.find(filter, { limit, projection, sort, session }).toArray();
    },
    countDocuments: async (filter, options) => {
      assertOpen();
      return collection.countDocuments(filter, { ...options, session });
    },
    insertOne: async (document, options) => {
      assertOpen();
      const { acknowledged, insertedId } = await collection.insertOne(document, {
        ...options,
        session,
      });
      return { acknowledged, insertedId };
    },
    updateOne: async (filter, update, options) => {
      assertOpen();
      return collection.updateOne(filter, update, { ...options, session });
    },
    updateMany: async (filter, update, options) => {
      assertOpen();
      return collection.updateMany(filter, update, { ...options, session });
    },
    findOneAndUpdate: async (filter, update, options) => {
      assertOpen();
      return collection.findOneAndUpdate(filter, update, {
        ...options,
        includeResultMetadata: false,
        session,
      });
    },
  } satisfies Handle);
}

function appendOnly(handle: Handle): AppendHandle {
  return Object.freeze({
    findOne: handle.findOne,
    findMany: handle.findMany,
    insertOne: handle.insertOne,
  });
}

function readOnly(handle: Handle): ReadHandle {
  return Object.freeze({
    findOne: handle.findOne,
    findMany: handle.findMany,
    countDocuments: handle.countDocuments,
  });
}

/** Advances the named guards in this session, as every guarded transaction does; never creates one. */
function guardToucher(db: Db, session: ClientSession, assertOpen: () => void) {
  const guards = db.collection<{ _id: string; version: number; updatedAt: Date }>(
    collections.orgGuards,
  );
  return async (names: readonly OrgGuardId[]) => {
    for (const name of names) {
      assertOpen();
      if (!(orgGuardIds as readonly string[]).includes(name)) {
        throw new Error(`Unknown organisation guard: ${name}.`);
      }
      const { matchedCount } = await guards.updateOne(
        { _id: name },
        { $inc: { version: 1 }, $set: { updatedAt: new Date() } },
        { session },
      );
      if (matchedCount === 0) {
        throw new Error(`Organisation guard ${name} is missing; it is created by migration.`);
      }
    }
  };
}

/** Builds the transaction context for one attempt. Exported for the shape tests only. */
export function transactionContext(
  db: Db,
  session: ClientSession,
  assertOpen: () => void = () => {},
): PeopleTx {
  const touchGuards = guardToucher(db, session, assertOpen);
  const expiryUses = db.collection<{ _id: string; usedAt: Date }>(collections.passwordExpiryUses);
  const grantUses = db.collection<EnrolmentGrantUse>(collections.enrolmentGrantUses);

  return Object.freeze({
    people: bind(db.collection<StoredDocument>(collections.people), session, assertOpen),
    memberships: bind(db.collection<StoredDocument>(collections.memberships), session, assertOpen),
    auditEvents: bind(db.collection<StoredDocument>(collections.auditEvents), session, assertOpen),
    departments: bind(db.collection<StoredDocument>(collections.departments), session, assertOpen),
    locations: bind(db.collection<StoredDocument>(collections.locations), session, assertOpen),
    permissions: readOnly(
      bind(db.collection<StoredDocument>(collections.permissions), session, assertOpen),
    ),
    async recordPasswordExpiryUse(userId, expiresAt, usedAt) {
      assertOpen();
      await expiryUses.insertOne(
        { _id: passwordExpiryUseId(userId, expiresAt), usedAt },
        { session },
      );
    },
    async recordEnrolmentGrantUse(use) {
      assertOpen();
      await grantUses.insertOne({ ...use }, { session });
    },
    touchGuards,
  });
}

/** The provisioner's context for one attempt. Exported for the shape tests only. */
export function provisionerContext(
  db: Db,
  session: ClientSession,
  assertOpen: () => void = () => {},
): ProvisionerTx {
  // The provisioner never records a password expiry's use; that is the people service's alone.
  const shared: Partial<PeopleTx> = { ...transactionContext(db, session, assertOpen) };
  delete shared.recordPasswordExpiryUse;
  delete shared.recordEnrolmentGrantUse;
  return Object.freeze({
    ...(shared as Tx),
    permissions: bind(db.collection<StoredDocument>(collections.permissions), session, assertOpen),
    factorTrust: bind(db.collection<StoredDocument>(collections.factorTrust), session, assertOpen),
    enrolmentGrants: appendOnly(
      bind(db.collection<StoredDocument>(collections.enrolmentGrants), session, assertOpen),
    ),
    enrolmentGrantUses: readOnly(
      bind(db.collection<StoredDocument>(collections.enrolmentGrantUses), session, assertOpen),
    ),
  });
}

/** The content service's context for one attempt. Exported for the shape tests only. */
export function contentContext(
  db: Db,
  session: ClientSession,
  assertOpen: () => void = () => {},
): ContentTx {
  const handle = (name: string) => bind(db.collection<StoredDocument>(name), session, assertOpen);
  const appendOnly = (name: string): AppendHandle => {
    const bound = handle(name);
    return Object.freeze({
      findOne: bound.findOne,
      findMany: bound.findMany,
      insertOne: bound.insertOne,
    });
  };
  const groups = handle(collections.questionGroups);
  return Object.freeze({
    memberships: readOnly(handle(collections.memberships)),
    people: readOnly(handle(collections.people)),
    departments: readOnly(handle(collections.departments)),
    policies: handle(collections.policies),
    policyVersions: appendOnly(collections.policyVersions),
    faqs: handle(collections.faqs),
    faqVersions: appendOnly(collections.faqVersions),
    forms: Object.freeze({ findOne: handle(collections.forms).findOne }),
    auditEvents: Object.freeze({ insertOne: handle(collections.auditEvents).insertOne }),
    contentEvents: Object.freeze({ insertOne: handle(collections.contentEvents).insertOne }),
    questionGroups: Object.freeze({
      findOne: groups.findOne,
      updateOne: groups.updateOne,
    }),
    openKeys: Object.freeze({
      findOne: handle(collections.openKeys).findOne,
      async deleteOne(filter: Filter<StoredDocument>) {
        assertOpen();
        const { deletedCount } = await db
          .collection<StoredDocument>(collections.openKeys)
          .deleteOne(filter, { session });
        return { deletedCount };
      },
    }),
    questions: Object.freeze({ findMany: handle(collections.questions).findMany }),
    questionTexts: Object.freeze({ findMany: handle(collections.questionTexts).findMany }),
    questionEvents: Object.freeze({ insertOne: handle(collections.questionEvents).insertOne }),
    faqSuggestions: (() => {
      const outlines = handle(collections.faqSuggestions);
      return Object.freeze({ findOne: outlines.findOne, updateOne: outlines.updateOne });
    })(),
    faqSuggestionTexts: Object.freeze({
      updateOne: handle(collections.faqSuggestionTexts).updateOne,
    }),
    faqSuggestionWithdrawals: Object.freeze({
      findOne: handle(collections.faqSuggestionWithdrawals).findOne,
    }),
    suggestionEvents: Object.freeze({ insertOne: handle(collections.suggestionEvents).insertOne }),
  });
}

/** The question service's context for one attempt. Exported for the shape tests only. */
export function questionContext(
  db: Db,
  session: ClientSession,
  assertOpen: () => void = () => {},
): QuestionTx {
  const collection = (name: string) => db.collection<StoredDocument>(name);
  const handle = (name: string) => bind(collection(name), session, assertOpen);
  const texts = handle(collections.questionTexts);
  const keys = handle(collections.openKeys);
  const daily = handle(collections.dailyAsks);
  return Object.freeze({
    memberships: readOnly(handle(collections.memberships)),
    people: readOnly(handle(collections.people)),
    questions: handle(collections.questions),
    questionTexts: Object.freeze({
      findOne: texts.findOne,
      findMany: texts.findMany,
      insertOne: texts.insertOne,
    }),
    questionGroups: handle(collections.questionGroups),
    openKeys: Object.freeze({
      findOne: keys.findOne,
      insertOne: keys.insertOne,
      async deleteOne(filter: Filter<StoredDocument>) {
        assertOpen();
        const { deletedCount } = await collection(collections.openKeys).deleteOne(filter, {
          session,
        });
        return { deletedCount };
      },
    }),
    dailyAsks: Object.freeze({ findOne: daily.findOne, updateOne: daily.updateOne }),
    questionVectors: Object.freeze({ insertOne: handle(collections.questionVectors).insertOne }),
    auditEvents: Object.freeze({ insertOne: handle(collections.auditEvents).insertOne }),
  });
}

export function requestContext(
  db: Db,
  session: ClientSession,
  assertOpen: () => void = () => {},
): RequestTx {
  const collection = (name: string) => db.collection<StoredDocument>(name);
  const handle = (name: string) => bind(collection(name), session, assertOpen);
  const drafts = handle(collections.requestDrafts);
  const daily = handle(collections.dailyCounts);
  const requests = handle(collections.requests);
  const insertOnly = (name: string) => Object.freeze({ insertOne: handle(name).insertOne });
  return Object.freeze({
    memberships: readOnly(handle(collections.memberships)),
    people: readOnly(handle(collections.people)),
    forms: readOnly(handle(collections.forms)),
    formVersions: readOnly(handle(collections.formVersions)),
    requestDrafts: Object.freeze({
      findOne: drafts.findOne,
      findMany: drafts.findMany,
      insertOne: drafts.insertOne,
      updateOne: drafts.updateOne,
      async deleteOne(filter: Filter<StoredDocument>) {
        assertOpen();
        const { deletedCount } = await collection(collections.requestDrafts).deleteOne(filter, {
          session,
        });
        return { deletedCount };
      },
    }),
    dailyCounts: Object.freeze({ findOne: daily.findOne, updateOne: daily.updateOne }),
    requests: Object.freeze({
      findOne: requests.findOne,
      insertOne: requests.insertOne,
      updateOne: requests.updateOne,
    }),
    requestRecords: insertOnly(collections.requestRecords),
    requestAnswers: insertOnly(collections.requestAnswers),
    requestDecisions: Object.freeze({
      findOne: handle(collections.requestDecisions).findOne,
      insertOne: handle(collections.requestDecisions).insertOne,
    }),
    requestNotes: insertOnly(collections.requestNotes),
    requestEvents: insertOnly(collections.requestEvents),
    auditEvents: insertOnly(collections.auditEvents),
    touchGuards: guardToucher(db, session, assertOpen),
  });
}

/** The notification service's handles: notices read to check the recipient, marks inserted. */
export type NoticeHandles = Readonly<{
  notifications: Readonly<Pick<Collection<Document>, "findOne" | "find">>;
  notificationReads: Readonly<Pick<Collection<Document>, "insertOne" | "insertMany">>;
}>;

/**
 * The notification service's handles. A read mark is one insert, so marking needs no
 * transaction; notices are only read, and marks only inserted, never read back, changed or
 * removed. Nothing else may call it (scan in transaction.test.ts).
 */
export function noticeHandles(client: MongoClient, database: string): NoticeHandles {
  const db = client.db(database);
  const notices = db.collection<Document>(collections.notifications);
  const reads = db.collection<Document>(collections.notificationReads);
  return Object.freeze({
    notifications: Object.freeze({
      findOne: notices.findOne.bind(notices),
      find: notices.find.bind(notices),
    }),
    notificationReads: Object.freeze({
      insertOne: reads.insertOne.bind(reads),
      insertMany: reads.insertMany.bind(reads),
    }),
  });
}

/** The most question vectors one nearest search returns. */
export const maxNearestQuestions = 50;

/**
 * The questions whose kept vectors are nearest `vector`, best first: only vectors of `model`
 * whose words are still kept at `now`. A vector search cannot run inside a transaction, so this
 * is the question service's one read outside one; it returns ids and scores only, never a vector
 * or words. Nothing else may call it (scan in transaction.test.ts).
 */
export async function nearestQuestionVectors(
  client: MongoClient,
  database: string,
  query: { vector: readonly number[]; model: string; now: Date; limit?: number; maxTimeMS: number },
): Promise<{ questionId: string; score: number }[]> {
  const limit = Math.min(query.limit ?? maxNearestQuestions, maxNearestQuestions);
  const found = await client
    .db(database)
    .collection(collections.questionVectors)
    .aggregate(
      [
        {
          $vectorSearch: {
            index: "question_vector",
            path: "embedding",
            queryVector: [...query.vector],
            numCandidates: limit * 4,
            limit,
            filter: {
              $and: [{ embeddingModel: { $eq: query.model } }, { expiresAt: { $gt: query.now } }],
            },
          },
        },
        { $project: { _id: 1, score: { $meta: "vectorSearchScore" } } },
      ],
      { maxTimeMS: Math.max(1, Math.floor(query.maxTimeMS)) },
    )
    .toArray();
  return found.map((hit) => ({ questionId: String(hit._id), score: Number(hit.score) }));
}

/** The suggestion service's context for one attempt. Exported for the shape tests only. */
export function suggestionContext(
  db: Db,
  session: ClientSession,
  assertOpen: () => void = () => {},
): SuggestionTx {
  const handle = (name: string) => bind(db.collection<StoredDocument>(name), session, assertOpen);
  const counts = handle(collections.suggestionCounts);
  return Object.freeze({
    memberships: readOnly(handle(collections.memberships)),
    people: readOnly(handle(collections.people)),
    faqs: Object.freeze({ findOne: handle(collections.faqs).findOne }),
    faqSuggestions: appendOnly(handle(collections.faqSuggestions)),
    faqSuggestionTexts: Object.freeze({
      insertOne: handle(collections.faqSuggestionTexts).insertOne,
    }),
    faqSuggestionWithdrawals: appendOnly(handle(collections.faqSuggestionWithdrawals)),
    suggestionCounts: Object.freeze({ findOne: counts.findOne, updateOne: counts.updateOne }),
    auditEvents: Object.freeze({ insertOne: handle(collections.auditEvents).insertOne }),
  });
}

/** A transaction, with every retry, ran past its time limit and was abandoned. */
export class TransactionTimeLimit extends Error {
  constructor(limitMs: number) {
    super(`The transaction did not finish within ${limitMs} ms and was abandoned.`);
    this.name = "TransactionTimeLimit";
  }
}

/** The default time limit for one transaction, every retry and the commit included. */
export const defaultTransactionTimeLimitMs = 10_000;

/**
 * Runs one attempt of `work` until it settles or the deadline passes. When either happens the
 * attempt is closed: its handles refuse every further call, so an abandoned callback cannot write
 * outside the transaction or into a retry. A late failure of the abandoned callback is ignored.
 */
function attempt<T>(
  work: (assertOpen: () => void) => Promise<T>,
  deadline: number,
  limitMs: number,
): Promise<T> {
  let open = true;
  const assertOpen = () => {
    if (!open) throw new TransactionTimeLimit(limitMs);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => {
        open = false;
        reject(new TransactionTimeLimit(limitMs));
      },
      Math.max(0, deadline - Date.now()),
    );
  });
  const running = work(assertOpen);
  running.catch(() => {});
  return Promise.race([running, expiry]).finally(() => {
    open = false;
    clearTimeout(timer);
  });
}

/**
 * Runs `work` as one multi-document transaction: snapshot reads, majority writes, primary only.
 *
 * The driver retries the whole callback after a transient error, such as a write conflict with a
 * concurrent transaction, and retries the commit when its outcome is unknown. So the callback must
 * contain database work through `tx` only: a Supabase call, an email or an outbox send inside it
 * would run again on every retry.
 *
 * Every attempt and the commit share one time limit. An attempt that is still running at the
 * limit is abandoned with TransactionTimeLimit, which is not retried, so the driver aborts the
 * transaction instead of retrying for up to two minutes; no attempt starts after the limit.
 *
 * The client is the people admin user's. Privileged modules must not query it directly; the scan
 * in transaction.test.ts refuses .db(), .collection() and sessions anywhere else in privileged/.
 */
export function inTransaction<T>(
  client: MongoClient,
  database: string,
  work: (tx: PeopleTx) => Promise<T>,
  options: { timeLimitMs?: number } = {},
): Promise<T> {
  return run(client, database, transactionContext, work, options);
}

/**
 * The same transaction for the command-line provisioner, whose context can write permissions.
 * Its client is the provisioner user's; nothing else may call it (scan in transaction.test.ts).
 */
export function inProvisionerTransaction<T>(
  client: MongoClient,
  database: string,
  work: (tx: ProvisionerTx) => Promise<T>,
  options: { timeLimitMs?: number } = {},
): Promise<T> {
  return run(client, database, provisionerContext, work, options);
}

/**
 * The same transaction for the content service, over the content admin user's client. Nothing else
 * may call it (scan in transaction.test.ts).
 */
export function inContentTransaction<T>(
  client: MongoClient,
  database: string,
  work: (tx: ContentTx) => Promise<T>,
  options: { timeLimitMs?: number } = {},
): Promise<T> {
  return run(client, database, contentContext, work, options);
}

/** The form publisher's context for one attempt. Exported for the shape tests only. */
export function formContext(
  db: Db,
  session: ClientSession,
  assertOpen: () => void = () => {},
): FormTx {
  const handle = (name: string) => bind(db.collection<StoredDocument>(name), session, assertOpen);
  const forms = handle(collections.forms);
  const versions = handle(collections.formVersions);
  return Object.freeze({
    forms: Object.freeze({
      findOne: forms.findOne,
      insertOne: forms.insertOne,
      updateOne: forms.updateOne,
    }),
    formVersions: Object.freeze({ findOne: versions.findOne, insertOne: versions.insertOne }),
    auditEvents: Object.freeze({ insertOne: handle(collections.auditEvents).insertOne }),
    departments: Object.freeze({ findOne: handle(collections.departments).findOne }),
  });
}

/**
 * The same transaction for the question service, over the question user's client. Nothing else
 * may call it (scan in transaction.test.ts).
 */
export function inQuestionTransaction<T>(
  client: MongoClient,
  database: string,
  work: (tx: QuestionTx) => Promise<T>,
  options: { timeLimitMs?: number } = {},
): Promise<T> {
  return run(client, database, questionContext, work, options);
}

/**
 * The same transaction for the suggestion service, over the suggestion user's client. Nothing else
 * may call it (scan in transaction.test.ts).
 */
export function inSuggestionTransaction<T>(
  client: MongoClient,
  database: string,
  work: (tx: SuggestionTx) => Promise<T>,
  options: { timeLimitMs?: number } = {},
): Promise<T> {
  return run(client, database, suggestionContext, work, options);
}

/**
 * The same transaction for the request service, over the request user's client. Nothing else may
 * call it (scan in transaction.test.ts).
 */
export function inRequestTransaction<T>(
  client: MongoClient,
  database: string,
  work: (tx: RequestTx) => Promise<T>,
  options: { timeLimitMs?: number } = {},
): Promise<T> {
  return run(client, database, requestContext, work, options);
}

/**
 * The same transaction for the form publisher, over the hr-forms user's client. Nothing else may
 * call it (scan in transaction.test.ts).
 */
export function inFormTransaction<T>(
  client: MongoClient,
  database: string,
  work: (tx: FormTx) => Promise<T>,
  options: { timeLimitMs?: number } = {},
): Promise<T> {
  return run(client, database, formContext, work, options);
}

async function run<C, T>(
  client: MongoClient,
  database: string,
  context: (db: Db, session: ClientSession, assertOpen: () => void) => C,
  work: (tx: C) => Promise<T>,
  { timeLimitMs = defaultTransactionTimeLimitMs }: { timeLimitMs?: number },
): Promise<T> {
  const db = client.db(database);
  const deadline = Date.now() + timeLimitMs;
  return client.withSession((session) =>
    session.withTransaction(
      () => {
        if (Date.now() >= deadline) throw new TransactionTimeLimit(timeLimitMs);
        return attempt(
          (assertOpen) => work(context(db, session, assertOpen)),
          deadline,
          timeLimitMs,
        );
      },
      {
        readConcern: { level: "snapshot" },
        writeConcern: { w: "majority" },
        readPreference: "primary",
        maxCommitTimeMS: timeLimitMs,
      },
    ),
  );
}

/**
 * A collection's validator settings, or null when the collection does not exist. It reads
 * collection options only, never documents, so the provisioner can refuse to write before the
 * migration that creates a collection has run: an insert would otherwise create it unvalidated.
 */
export async function collectionRules(
  client: MongoClient,
  database: string,
  name: string,
): Promise<{ validator?: Document; validationLevel?: string; validationAction?: string } | null> {
  const [info] = await client
    .db(database)
    .listCollections({ name }, { nameOnly: false, authorizedCollections: true })
    .toArray();
  return info ? ((info as { options?: Document }).options ?? {}) : null;
}

/** The access log's one write: an entry, inserted outside any transaction. */
export type AccessLogHandles = { readonly accessEvents: Pick<Handle, "insertOne"> };

/**
 * The access log's handles. Recording an opening is a single insert that must not wait on, or
 * fail with, the read it records, so it runs outside a transaction, and this frozen set is all the
 * access log can reach: insert into accessEvents, nothing else. Nothing but access-log.ts may call
 * it (scan in transaction.test.ts).
 */
export function accessLogHandles(client: MongoClient, database: string): AccessLogHandles {
  const events = client.db(database).collection<StoredDocument>(collections.accessEvents);
  return Object.freeze({
    accessEvents: Object.freeze({
      insertOne: (document: Document, options?: NoSession<InsertOneOptions>) =>
        events.insertOne(document, { ...options }),
    }),
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
