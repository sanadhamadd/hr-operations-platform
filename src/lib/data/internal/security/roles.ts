import type { Db } from "mongodb";

import { applicationCollections, collections } from "../collections";

/** The privilege actions this project grants. Anything not listed here is never granted. */
export type PrivilegeAction =
  | "find"
  | "changeStream"
  | "insert"
  | "update"
  | "remove"
  | "createCollection"
  | "collMod"
  | "createIndex"
  | "dropIndex"
  | "listCollections"
  | "listIndexes"
  | "createSearchIndexes"
  | "updateSearchIndex"
  | "dropSearchIndex"
  | "listSearchIndexes";

/** Actions on one collection, or on the whole database when `collection` is null. */
export type Grant = { collection: string | null; actions: readonly PrivilegeAction[] };

/** A custom role: its own grants only, never inherited roles. */
export type RoleSpec = { name: string; grants: readonly Grant[] };

export type Privilege = { resource: { db: string; collection: string }; actions: string[] };

/**
 * The application role only reads: people, organisation, memberships, permissions and audit
 * history, and each member's notices and suggestions. It writes nothing, audit events included,
 * since change history comes only from the people admin and the provisioner. It cannot touch the
 * organisation guards, change schema or indexes, or reach the migration records, example data or
 * other databases.
 */
export const appRole: RoleSpec = {
  name: "hrApp",
  grants: [
    ...[
      collections.auditEvents,
      collections.departments,
      collections.locations,
      collections.people,
      collections.memberships,
      collections.permissions,
      collections.factorTrust,
      collections.passwordExpiryUses,
      collections.enrolmentGrants,
      collections.enrolmentGrantUses,
      // Published policies for everyone, and drafts for HR: the access module decides who sees
      // which, as for people. The content outbox is not readable by the application.
      collections.policies,
      collections.policyVersions,
      // FAQs and their history, filtered by audience in the access module.
      collections.faqs,
      collections.faqVersions,
      // The searchable chunks, read only through the keyword search, which filters by audience
      // inside the search.
      collections.knowledgeChunks,
      // Questions, their words and groups: an asker reads their own words, HR the groups, as the
      // access module decides. The open keys and daily counts are not readable: a hash of the
      // words is treated as the words.
      collections.questions,
      collections.questionTexts,
      collections.questionGroups,
      // Forms, and requests with their outline, answers, decisions and notes: the access modules
      // decide who sees which. A person's drafts are read only through the request service, and
      // the daily counts and the request outbox are not readable.
      collections.forms,
      collections.formVersions,
      collections.requests,
      collections.requestRecords,
      collections.requestAnswers,
      collections.requestDecisions,
      collections.requestNotes,
      // A member's own notices and read marks, for the bell and the notifications page; the
      // notifier's and the retention command's state, for HR's banners. The outboxes stay
      // unreadable.
      collections.notifications,
      collections.notificationReads,
      collections.notifierState,
      collections.retentionState,
      // The access log, for HR's "Viewed by"; FAQ suggestions, their words and withdrawals, for
      // the suggester's list and HR's queue. The suggestion counters are not readable.
      collections.accessEvents,
      collections.faqSuggestions,
      collections.faqSuggestionTexts,
      collections.faqSuggestionWithdrawals,
    ].map((collection): Grant => ({ collection, actions: ["find"] })),
  ],
};

/**
 * The privileged writer of policies and FAQs, used only by the content service. It reads the
 * acting user's membership and person to check them inside each transaction. Published policy
 * versions and FAQ versions are snapshots it may insert but never update or remove, so history
 * cannot change; it updates only the policy and FAQ documents. It appends audit events and outbox
 * records. Answering a question group with an FAQ resolves the group, reads its askers and writes a
 * question event; deciding an FAQ suggestion records the decision and writes a suggestion event.
 * Its only removal is a resolved group's open key.
 */
export const contentAdminRole: RoleSpec = {
  name: "hrContentAdmin",
  grants: [
    { collection: collections.policies, actions: ["find", "insert", "update"] },
    { collection: collections.policyVersions, actions: ["find", "insert"] },
    { collection: collections.faqs, actions: ["find", "insert", "update"] },
    // FAQ history, like published policy text, is only ever appended to.
    { collection: collections.faqVersions, actions: ["find", "insert"] },
    // To check that a department audience names a department.
    { collection: collections.departments, actions: ["find"] },
    { collection: collections.contentEvents, actions: ["insert"] },
    { collection: collections.auditEvents, actions: ["insert"] },
    { collection: collections.memberships, actions: ["find"] },
    { collection: collections.people, actions: ["find"] },
    // To check that a form an FAQ links to exists and takes requests; it never writes a form.
    { collection: collections.forms, actions: ["find"] },
    // Answering a question group: the group is read and resolved once, its open key removed, and
    // its askers read (who asked, and whether their words are still kept) to name in the event.
    { collection: collections.questionGroups, actions: ["find", "update"] },
    { collection: collections.openKeys, actions: ["find", "remove"] },
    { collection: collections.questions, actions: ["find"] },
    { collection: collections.questionTexts, actions: ["find"] },
    { collection: collections.questionEvents, actions: ["insert"] },
    // Deciding an FAQ suggestion: the outline and HR's note are updated; a withdrawal refuses it.
    // The suggester's words are never read here, only HR's note set on them.
    { collection: collections.faqSuggestions, actions: ["find", "update"] },
    { collection: collections.faqSuggestionTexts, actions: ["update"] },
    { collection: collections.faqSuggestionWithdrawals, actions: ["find"] },
    { collection: collections.suggestionEvents, actions: ["insert"] },
  ],
};

/**
 * The writer of questions, used only by the question service. It reads the acting user's
 * membership and person to check them inside each transaction. A question's words are inserted
 * and never changed; the role removes nothing but open keys, when a group is resolved, so words
 * and askers leave only by the TTL. It appends audit events.
 */
export const questionsRole: RoleSpec = {
  name: "hrQuestions",
  grants: [
    { collection: collections.questions, actions: ["find", "insert", "update"] },
    { collection: collections.questionTexts, actions: ["find", "insert"] },
    { collection: collections.questionGroups, actions: ["find", "insert", "update"] },
    { collection: collections.openKeys, actions: ["find", "insert", "remove"] },
    { collection: collections.dailyAsks, actions: ["find", "insert", "update"] },
    // Vectors are inserted once and searched; never changed or removed, so they leave by the TTL.
    { collection: collections.questionVectors, actions: ["find", "insert"] },
    { collection: collections.auditEvents, actions: ["insert"] },
    { collection: collections.memberships, actions: ["find"] },
    { collection: collections.people, actions: ["find"] },
  ],
};

/**
 * The writer of drafts and requests, used only by the request service. It reads the acting user's
 * membership and person, and the requester's, to check them inside each transaction. A submitted
 * request's outline, answers, decisions and notes are inserted and never changed or removed, so no
 * outcome can be rewritten and one outcome per step holds in the database. It removes only drafts,
 * when they are submitted or discarded. It touches the organisation guards, but cannot create
 * them, and it cannot write forms.
 */
export const requestsRole: RoleSpec = {
  name: "hrRequests",
  grants: [
    { collection: collections.forms, actions: ["find"] },
    { collection: collections.formVersions, actions: ["find"] },
    { collection: collections.requestDrafts, actions: ["find", "insert", "update", "remove"] },
    { collection: collections.requestRecords, actions: ["find", "insert"] },
    { collection: collections.requestAnswers, actions: ["find", "insert"] },
    { collection: collections.requestDecisions, actions: ["find", "insert"] },
    { collection: collections.requestNotes, actions: ["find", "insert"] },
    { collection: collections.requests, actions: ["find", "insert", "update"] },
    { collection: collections.dailyCounts, actions: ["find", "insert", "update"] },
    { collection: collections.requestEvents, actions: ["find", "insert"] },
    { collection: collections.auditEvents, actions: ["insert"] },
    { collection: collections.memberships, actions: ["find"] },
    { collection: collections.people, actions: ["find"] },
    { collection: collections.orgGuards, actions: ["find", "update"] },
  ],
};

/**
 * The form publisher, a command-line tool: the only writer of forms, so a form's chain and
 * audiences can't be changed by anything the web application holds. Versions are only ever
 * inserted. It appends audit events, and reads departments only to refuse an audience that names
 * one that doesn't exist.
 */
export const formPublisherRole: RoleSpec = {
  name: "hrFormPublisher",
  grants: [
    { collection: collections.forms, actions: ["find", "insert", "update"] },
    { collection: collections.formVersions, actions: ["find", "insert"] },
    { collection: collections.auditEvents, actions: ["insert"] },
    { collection: collections.departments, actions: ["find"] },
  ],
};

/**
 * The retention command, run from the command line: it dates the answers and notes of ended
 * requests, and a leaver's, so the TTL index deletes them, removes leftover drafts, and removes
 * outbox events the notifier has passed or that are past their ceiling. It reads requests, their
 * outlines and decisions, people, memberships and the notifier's places to decide which. Its code
 * writes only the expiry date, and in retentionState only the newest event time it removed; the
 * database can't limit an update to one field, so a test holds that. It inserts only its own
 * retentionState documents, and cannot touch a decision, an outline, a request or a notice.
 */
export const retentionRole: RoleSpec = {
  name: "hrRetention",
  grants: [
    { collection: collections.requestAnswers, actions: ["find", "update"] },
    { collection: collections.requestNotes, actions: ["find", "update"] },
    { collection: collections.requestDrafts, actions: ["find", "remove"] },
    { collection: collections.requests, actions: ["find"] },
    { collection: collections.requestRecords, actions: ["find"] },
    { collection: collections.requestDecisions, actions: ["find"] },
    { collection: collections.people, actions: ["find"] },
    { collection: collections.memberships, actions: ["find"] },
    { collection: collections.notifierState, actions: ["find"] },
    { collection: collections.requestEvents, actions: ["find", "remove"] },
    { collection: collections.questionEvents, actions: ["find", "remove"] },
    { collection: collections.suggestionEvents, actions: ["find", "remove"] },
    // Raises removedUpTo with an upsert on its id, which needs insert and update but no find.
    { collection: collections.retentionState, actions: ["insert", "update"] },
  ],
};

/**
 * The privileged writer of people and memberships, used only by the people service. It may append
 * audit events but never update or remove them, and it may update the organisation guards but not
 * insert them, so a guard can never be created by an upsert: guards come only from the migration.
 * It removes nothing anywhere; leavers are anonymised, not deleted.
 */
export const peopleAdminRole: RoleSpec = {
  name: "hrPeopleAdmin",
  grants: [
    { collection: collections.people, actions: ["find", "insert", "update"] },
    { collection: collections.memberships, actions: ["find", "insert", "update"] },
    { collection: collections.auditEvents, actions: ["insert"] },
    { collection: collections.departments, actions: ["find"] },
    { collection: collections.locations, actions: ["find"] },
    { collection: collections.orgGuards, actions: ["find", "update"] },
    { collection: collections.permissions, actions: ["find"] },
    // No action at all on the trust registry: an update grant covers every field, trusted factors
    // included. A password expiry is used up by inserting its use record, never by changing the
    // registry; insert only, so a use can be neither read back, changed nor removed.
    { collection: collections.passwordExpiryUses, actions: ["insert"] },
    // An enrolment grant is spent by inserting its use record, insert only, as for expiries. The
    // grants themselves stay out of reach: the code check reads them through the application login.
    { collection: collections.enrolmentGrantUses, actions: ["insert"] },
  ],
};

/**
 * The command-line provisioner: the only writer of permissions, so only the command line grants
 * people.manage. It also creates people and memberships for new accounts, audits every change and
 * touches the organisation guards. Like the people admin, it removes nothing: a revoke empties a
 * grant list, and guards are only ever updated. It may list collection options (never data), so
 * it can refuse to write before the migration that creates permissions with its validator.
 */
export const provisionerRole: RoleSpec = {
  name: "hrProvisioner",
  grants: [
    { collection: collections.people, actions: ["find", "insert", "update"] },
    { collection: collections.memberships, actions: ["find", "insert", "update"] },
    { collection: collections.permissions, actions: ["find", "insert", "update"] },
    { collection: collections.auditEvents, actions: ["insert"] },
    { collection: collections.departments, actions: ["find"] },
    { collection: collections.locations, actions: ["find"] },
    { collection: collections.orgGuards, actions: ["find", "update"] },
    { collection: collections.factorTrust, actions: ["find", "insert", "update"] },
    // Enrolment grants are only ever inserted: a grant is superseded by a newer one, never changed.
    { collection: collections.enrolmentGrants, actions: ["find", "insert"] },
    // Read by confirm-enrolment, as context for the operator; never written.
    { collection: collections.enrolmentGrantUses, actions: ["find"] },
    { collection: null, actions: ["listCollections"] },
  ],
};

/**
 * The migration role changes schema and indexes and keeps the migration records. It reads the
 * application collections, people included, only so that a tightened validator can be checked
 * against existing documents before it is kept; without that read a migration could leave invalid
 * documents behind unnoticed. Its only write to application data is inserting the organisation
 * guards when they are seeded, and it creates and updates the search indexes on the chunks and
 * the question vectors. It cannot manage users or roles.
 */
export const adminRole: RoleSpec = {
  name: "hrAdmin",
  grants: [
    {
      collection: null,
      actions: [
        "createCollection",
        "collMod",
        "createIndex",
        "dropIndex",
        "listCollections",
        "listIndexes",
        // Listed for the whole database: the server checks this action there, not per collection.
        "listSearchIndexes",
      ],
    },
    { collection: collections.schemaMigrations, actions: ["find", "insert"] },
    {
      collection: collections.schemaMigrationLocks,
      actions: ["find", "insert", "update", "remove"],
    },
    ...applicationCollections.map((collection): Grant => ({
      collection,
      actions:
        collection === collections.orgGuards
          ? ["find", "insert"]
          : collection === collections.knowledgeChunks || collection === collections.questionVectors
            ? // The search indexes are made and kept by migrations, on these collections only; a
              // vector index cannot be changed in place, so a changed one is dropped and made again.
              ["find", "createSearchIndexes", "updateSearchIndex", "dropSearchIndex"]
            : ["find"],
    })),
  ],
};

/**
 * The indexer: it follows the content outbox and rebuilds the searchable chunks. It reads
 * published content and FAQs, watches the outbox, and writes only the chunks and its own place in
 * the outbox. It cannot change any content, history, audit event or outbox record.
 */
export const indexerRole: RoleSpec = {
  name: "hrIndexer",
  grants: [
    { collection: collections.policies, actions: ["find"] },
    { collection: collections.policyVersions, actions: ["find"] },
    { collection: collections.faqs, actions: ["find"] },
    { collection: collections.contentEvents, actions: ["find", "changeStream"] },
    { collection: collections.knowledgeChunks, actions: ["find", "insert", "update", "remove"] },
    { collection: collections.indexerState, actions: ["find", "insert", "update", "remove"] },
  ],
};

/**
 * The notifier, a command-line process beside the application: it follows the request, question and
 * suggestion outboxes and writes notices. It reads requests, people and memberships to find
 * recipients (its people reads are held to the fields it decides on by the notifier's own test,
 * since a role can't limit fields), and the retention command's record of what it removed, for the
 * gap check. It inserts notices and never changes or removes one; its only other writes are its own
 * place, heartbeat and dead letters. It reads no answers, notes, question words, suggestions or
 * read marks.
 */
export const notifierRole: RoleSpec = {
  name: "hrNotifier",
  grants: [
    { collection: collections.requestEvents, actions: ["find", "changeStream"] },
    { collection: collections.questionEvents, actions: ["find", "changeStream"] },
    { collection: collections.suggestionEvents, actions: ["find", "changeStream"] },
    { collection: collections.requests, actions: ["find"] },
    { collection: collections.people, actions: ["find"] },
    { collection: collections.memberships, actions: ["find"] },
    { collection: collections.notifications, actions: ["insert"] },
    { collection: collections.notifierState, actions: ["find", "insert", "update"] },
    { collection: collections.retentionState, actions: ["find"] },
  ],
};

/**
 * The notification service's login: it reads notices to check the recipient and inserts read
 * marks. It can't make, change or remove a notice, and can't read the marks: marking all read
 * inserts and ignores the ones that exist.
 */
export const noticesRole: RoleSpec = {
  name: "hrNotices",
  grants: [
    { collection: collections.notifications, actions: ["find"] },
    { collection: collections.notificationReads, actions: ["insert"] },
  ],
};

/**
 * The suggestion service's login: it adds FAQ suggestions, their words and withdrawals, and counts
 * each person's suggestions in its own counter. It has no update on a suggestion, so it can't
 * record a decision; it reads FAQs, memberships and people but changes none, never reads anyone's
 * words back, and has nothing on the shared daily limits.
 */
export const suggestionsRole: RoleSpec = {
  name: "hrSuggestions",
  grants: [
    { collection: collections.faqs, actions: ["find"] },
    { collection: collections.memberships, actions: ["find"] },
    { collection: collections.people, actions: ["find"] },
    { collection: collections.faqSuggestions, actions: ["find", "insert"] },
    { collection: collections.faqSuggestionTexts, actions: ["insert"] },
    { collection: collections.faqSuggestionWithdrawals, actions: ["find", "insert"] },
    { collection: collections.suggestionCounts, actions: ["find", "insert", "update"] },
    { collection: collections.auditEvents, actions: ["insert"] },
  ],
};

/**
 * The access log's login: insert only, so it adds entries but can't read, change or remove one.
 * Entry ids are random, so a false entry can't block a true one.
 */
export const accessLogRole: RoleSpec = {
  name: "hrAccessLog",
  grants: [{ collection: collections.accessEvents, actions: ["insert"] }],
};

export const roleSpecs: readonly RoleSpec[] = [
  appRole,
  peopleAdminRole,
  provisionerRole,
  adminRole,
  contentAdminRole,
  indexerRole,
  questionsRole,
  requestsRole,
  formPublisherRole,
  retentionRole,
  notifierRole,
  noticesRole,
  suggestionsRole,
  accessLogRole,
];

/** The privileges a role spec grants in `database`, in MongoDB's own format, sorted. */
export function privilegesFor(database: string, spec: RoleSpec): Privilege[] {
  return spec.grants
    .map((grant) => ({
      resource: { db: database, collection: grant.collection ?? "" },
      actions: [...grant.actions].sort(),
    }))
    .sort((a, b) => a.resource.collection.localeCompare(b.resource.collection));
}

/** Creates each role, or replaces an existing role's privileges exactly. */
export async function ensureRoles(db: Db, specs: readonly RoleSpec[]): Promise<void> {
  for (const spec of specs) {
    const privileges = privilegesFor(db.databaseName, spec);
    const info = await db.command({ rolesInfo: spec.name });
    const exists = (info.roles as unknown[]).length > 0;

    await db.command(
      exists
        ? { updateRole: spec.name, privileges, roles: [] }
        : { createRole: spec.name, privileges, roles: [] },
    );
  }
}

export type UserSpec = { name: string; role: string; password: string };

/** Creates each user with exactly one role, or resets an existing user's password and role. */
export async function ensureUsers(db: Db, users: readonly UserSpec[]): Promise<void> {
  for (const user of users) {
    const roles = [{ role: user.role, db: db.databaseName }];
    const info = await db.command({ usersInfo: user.name });
    const exists = (info.users as unknown[]).length > 0;

    await db.command(
      exists
        ? { updateUser: user.name, pwd: user.password, roles }
        : { createUser: user.name, pwd: user.password, roles },
    );
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
