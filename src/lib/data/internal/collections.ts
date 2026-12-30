/**
 * Collection names, in one place so that roles, migrations and data access cannot drift apart.
 * Each entry notes its future shard key; nothing is sharded today.
 */
export const collections = {
  /** Example collection that proves the migration pattern. Shard key: none, test data only. */
  exampleItems: "exampleItems",
  /** Reference data, a few dozen documents. Shard key: none; stays unsharded. */
  departments: "departments",
  /** Reference data, a few dozen documents. Shard key: none; stays unsharded. */
  locations: "locations",
  /**
   * One document per person. Future shard key: { departmentId: 1, _id: 1 }. departmentId keeps
   * department lists and most "my team" queries on one shard; the _id suffix keeps chunks
   * splittable, since departmentId alone has few distinct values. Cost: a department transfer
   * changes the shard key, which MongoDB handles as a move of the document between shards; transfers
   * are rare, so targeted department reads are worth it. A hashed _id key would avoid moves but
   * spread every department and team query across all shards.
   */
  people: "people",
  /** One per account, keyed by the Supabase user id. Future shard key: { _id: "hashed" }; reads are single-account lookups. */
  memberships: "memberships",
  /**
   * Append-only history. Future shard key: { "target.type": 1, "target.id": 1, at: 1 }, so one
   * entity's history stays on one shard and writes spread across entities.
   */
  auditEvents: "auditEvents",
  /**
   * One document per organisation-wide invariant. Never sharded: a handful of documents, and every
   * guarded transaction writes one of them, which is what makes concurrent changes conflict.
   */
  orgGuards: "orgGuards",
  /**
   * Who holds people.manage, one document per account. Only the command-line provisioner writes it,
   * so "only the command line grants people.manage" holds in the database itself. Future shard
   * key: { _id: "hashed" }, like memberships.
   */
  permissions: "permissions",
  /**
   * One document per account whose authenticators the app trusts, keyed by the Supabase user id:
   * the trusted TOTP factor ids and the time of the last authenticator reset. Future shard key:
   * { _id: "hashed" }, like memberships.
   */
  factorTrust: "factorTrust",
  /**
   * One document per password expiry that has been used, keyed by the account id and the expiry's
   * deadline in epoch milliseconds. Only inserted, never changed or removed: the unique _id is what
   * lets an expiry be used once. Future shard key: { _id: "hashed" }, like memberships.
   */
  passwordExpiryUses: "passwordExpiryUses",
  /**
   * The provisioner's enrolment grants: one document per grant, holding only the hash of its
   * one-time code. Only inserted, never changed or removed, and only by the provisioner, so a grant
   * the access rule reads can come from the command line alone. Future shard key:
   * { authUserId: "hashed" }, since every read is one account's newest grant.
   */
  enrolmentGrants: "enrolmentGrants",
  /**
   * One document per enrolment grant that has been used, keyed by the grant's _id: the account,
   * the authenticator enrolled with it and when. Only inserted, never changed or removed: the unique
   * _id is what lets a grant be used once. Future shard key: { authUserId: "hashed" }, like grants.
   */
  enrolmentGrantUses: "enrolmentGrantUses",
  /**
   * Policies, one document each: slug, title, and the ids of the published version and the draft.
   * Its version moves on every change to the policy or its versions, so it guards concurrent edits.
   */
  policies: "policies",
  /** Every version of every policy. Published and retired versions are never edited again. */
  policyVersions: "policyVersions",
  /**
   * The content outbox: one record per change to policies (and later FAQs), written in the same
   * transaction, so the search index built later can follow every change without re-reading
   * history. Insert-only.
   */
  contentEvents: "contentEvents",
  /**
   * Answers to common questions, each with the audiences who may read it. Its version moves on
   * every change, which guards concurrent edits; current names its newest snapshot.
   */
  faqs: "faqs",
  /** Every version of every FAQ: one snapshot per change, never edited or removed. */
  faqVersions: "faqVersions",
  /**
   * The searchable text of published policy sections and readable FAQs, built from the content
   * outbox by the indexer and rebuilt from the current record, so it can always be recreated.
   */
  knowledgeChunks: "knowledgeChunks",
  /** The indexer's own state: where in the content outbox it has read up to. */
  indexerState: "indexerState",
  /**
   * One per question asked: its UTC day, outcome, FAQ and group, and nothing that names its asker
   * or its words. Its _id is a random UUID, so the id cannot date the ask. Future shard key:
   * { _id: "hashed" }.
   */
  questions: "questions",
  /**
   * A question's words and its asker, keyed by the question's id, deleted by a TTL index 90 days
   * after the ask. With them gone, the question is anonymous. Future shard key: { askedBy: 1 }.
   */
  questionTexts: "questionTexts",
  /** Questions grouped by their exact words, with a count and no text. Shard key: none. */
  questionGroups: "questionGroups",
  /**
   * The key of each open group, a hash of its normalised words, unique, so two identical questions
   * join one group. It expires with its representative's words. Shard key: none.
   */
  openKeys: "openKeys",
  /**
   * Each asker's number of asks on one UTC day, keyed by a hash of the account and the day, so
   * concurrent asks write the same document and a daily limit holds. Deleted two days later.
   */
  dailyAsks: "dailyAsks",
  /**
   * The vector of a question grouped by meaning, keyed by the question's id, with its words'
   * expiry and its own TTL index, so it is deleted with them. Readable by the question service
   * only. Shard key: none.
   */
  questionVectors: "questionVectors",
  /**
   * One per form: its slug, whether it takes new requests, and its current version. Shard key:
   * none; a handful of documents.
   */
  forms: "forms",
  /** Every version of every form: chain, audiences and fields. Only inserted. Shard key: none. */
  formVersions: "formVersions",
  /**
   * A person's unsubmitted answers, one per person and form, deleted by a TTL index 30 days after
   * the last save. Future shard key: { ownerId: "hashed" }; every read is one person's draft.
   */
  requestDrafts: "requestDrafts",
  /**
   * The outline of each submitted request: which form and version, who asked and when, by id and
   * with no answers. Only inserted. Future shard key: { _id: "hashed" }.
   */
  requestRecords: "requestRecords",
  /**
   * A request's answers, keyed by its id, deleted by a TTL index once the retention command dates
   * them. Only inserted by the application. Future shard key: { _id: "hashed" }.
   */
  requestAnswers: "requestAnswers",
  /**
   * One outcome per step of a request, unique by request and step. Only inserted. Future shard
   * key: { requestId: "hashed" }, so one request's decisions stay together.
   */
  requestDecisions: "requestDecisions",
  /**
   * A decision's note, keyed by the decision's id, deleted with the answers. Only inserted by the
   * application. Future shard key: { requestId: "hashed" }, like the decisions.
   */
  requestNotes: "requestNotes",
  /**
   * Each request's current state and step, written with its decisions in one transaction. Future
   * shard key: { _id: "hashed" }; queue reads go to every shard, and are paged.
   */
  requests: "requests",
  /**
   * Each person's submits, saves and decisions on one UTC day, keyed by a hash of the account, the
   * kind and the day, so a daily limit holds under concurrency. Deleted two days later.
   */
  dailyCounts: "dailyCounts",
  /**
   * The request outbox: one record per change of a request, by id and kind only, written in the
   * same transaction, for notices to follow later. Insert-only. Shard key: none.
   */
  requestEvents: "requestEvents",
  /**
   * One per notice: who it is for, its kind and what it names, by id only. Insert-only; its _id is
   * a hash of what it is about and the recipient, so it is made once. Removed by a TTL 90 days after
   * its event. Future shard key: { recipientId: "hashed" }, so a recipient's list is on one shard.
   */
  notifications: "notifications",
  /**
   * One per notice read, by its reader. Insert-only, removed with the notice. Future shard key:
   * { recipientId: "hashed" }, beside the notices.
   */
  notificationReads: "notificationReads",
  /**
   * The notifier's own state: its place in each outbox, its heartbeat, and dead letters, which
   * expire. A few documents and the dead letters. Shard key: none; stays unsharded.
   */
  notifierState: "notifierState",
  /** The newest event time the retention command removed, per outbox. Shard key: none. */
  retentionState: "retentionState",
  /**
   * The question outbox: one record per answered group, naming the askers to tell. Insert-only;
   * a TTL removes each 90 days after it was written, and the retention command earlier, once the
   * notifier has passed it. Shard key: none.
   */
  questionEvents: "questionEvents",
  /**
   * One per FAQ suggestion: who suggested a change to which FAQ, at which version, and HR's
   * decision, with no words. Kept; past its expiresAt a waiting one reads as expired. Future shard
   * key: { authUserId: "hashed" }, so a suggester's list is on one shard.
   */
  faqSuggestions: "faqSuggestions",
  /**
   * A suggestion's words: the reason, the offered wording and HR's note. Removed by a TTL with the
   * outline's expiry. Future shard key: { _id: "hashed" }.
   */
  faqSuggestionTexts: "faqSuggestionTexts",
  /** One per withdrawn suggestion, by its suggester. Insert-only. Future shard key: { _id: "hashed" }. */
  faqSuggestionWithdrawals: "faqSuggestionWithdrawals",
  /** The suggestion limit's daily counter, one per account and day. Shard key: none. */
  suggestionCounts: "suggestionCounts",
  /**
   * The suggestion outbox: one record per decided suggestion, naming the suggester to tell.
   * Insert-only, removed by the retention command. Shard key: none.
   */
  suggestionEvents: "suggestionEvents",
  /**
   * The access log: one per opening of a person's record or someone's private words, with no
   * content. Insert-only, random ids, kept until a period is set. Future shard key:
   * { subjectPersonId: "hashed" }, so a person's "Viewed by" list is on one shard.
   */
  accessEvents: "accessEvents",
  schemaMigrations: "schemaMigrations",
  schemaMigrationLocks: "schemaMigrationLocks",
} as const;

/** Collections holding application data, as opposed to the migration bookkeeping. */
export const applicationCollections: readonly string[] = [
  collections.exampleItems,
  collections.departments,
  collections.locations,
  collections.people,
  collections.memberships,
  collections.auditEvents,
  collections.orgGuards,
  collections.permissions,
  collections.factorTrust,
  collections.passwordExpiryUses,
  collections.enrolmentGrants,
  collections.enrolmentGrantUses,
  collections.policies,
  collections.policyVersions,
  collections.contentEvents,
  collections.faqs,
  collections.faqVersions,
  collections.knowledgeChunks,
  collections.indexerState,
  collections.questions,
  collections.questionTexts,
  collections.questionGroups,
  collections.openKeys,
  collections.dailyAsks,
  collections.questionVectors,
  collections.forms,
  collections.formVersions,
  collections.requestDrafts,
  collections.requestRecords,
  collections.requestAnswers,
  collections.requestDecisions,
  collections.requestNotes,
  collections.requests,
  collections.dailyCounts,
  collections.requestEvents,
  collections.notifications,
  collections.notificationReads,
  collections.notifierState,
  collections.retentionState,
  collections.questionEvents,
  collections.faqSuggestions,
  collections.faqSuggestionTexts,
  collections.faqSuggestionWithdrawals,
  collections.suggestionCounts,
  collections.suggestionEvents,
  collections.accessEvents,
];

/**
 * The _id of a password expiry's use record: the account id and the deadline in epoch
 * milliseconds. The policy reads it and the people service inserts it, so both name the same use.
 */
export function passwordExpiryUseId(authUserId: string, expiresAt: Date): string {
  return `${authUserId}:${expiresAt.getTime()}`;
}

/** The organisation-wide invariants, each guarded by one orgGuards document seeded by migration. */
export const orgGuardIds = ["activePeopleManagers", "reportingLines"] as const;

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
