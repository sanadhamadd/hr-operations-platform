import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { collections } from "@/lib/data/internal/collections";
import type { Db } from "@/lib/data/internal/connection";
import {
  adminRole,
  appRole,
  contentAdminRole,
  indexerRole,
  peopleAdminRole,
  provisionerRole,
  privilegesFor,
  questionsRole,
  requestsRole,
  formPublisherRole,
  retentionRole,
  roleSpecs,
} from "@/lib/data/internal/security/roles";
import { userNames } from "@/lib/data/internal/setup";

import { createTestDatabase, unauthorized, type TestDatabase } from "./support";

let db: TestDatabase;
let root: Db;
let admin: Db;
let app: Db;

beforeAll(async () => {
  db = await createTestDatabase(import.meta.url);
  [root, admin, app] = await Promise.all([db.as("root"), db.as("admin"), db.as("app")]);
});

afterAll(async () => {
  await db?.drop();
});

type RoleInfo = {
  privileges: { resource: { db: string; collection: string }; actions: string[] }[];
  roles: unknown[];
  inheritedRoles: unknown[];
};

function normalise(privileges: RoleInfo["privileges"]) {
  return privileges
    .map((privilege) => ({ resource: privilege.resource, actions: [...privilege.actions].sort() }))
    .sort((a, b) => a.resource.collection.localeCompare(b.resource.collection));
}

// Written out by hand rather than derived from the role specs, so that widening a spec in
// src/lib/data fails this test until the expectation is deliberately changed too.
function expectedPrivileges(database: string): Record<string, RoleInfo["privileges"]> {
  const on = (collection: string, actions: string[]) => ({
    resource: { db: database, collection },
    actions: actions.sort(),
  });
  return {
    hrApp: [
      on("auditEvents", ["find"]),
      on("factorTrust", ["find"]),
      on("departments", ["find"]),
      on("enrolmentGrants", ["find"]),
      on("enrolmentGrantUses", ["find"]),
      on("locations", ["find"]),
      on("memberships", ["find"]),
      on("passwordExpiryUses", ["find"]),
      on("people", ["find"]),
      on("permissions", ["find"]),
      on("policies", ["find"]),
      on("policyVersions", ["find"]),
      on("faqs", ["find"]),
      on("faqVersions", ["find"]),
      // Read only, through the keyword search; never written and never indexed by the app.
      on("knowledgeChunks", ["find"]),
      // Read through the access module: an asker's own words, HR's groups. The open keys and the
      // daily counts are not readable at all.
      on("questions", ["find"]),
      on("questionTexts", ["find"]),
      on("questionGroups", ["find"]),
      // Read through the form and request access modules. Drafts, daily counts and the request
      // outbox are not readable.
      on("forms", ["find"]),
      on("formVersions", ["find"]),
      on("requests", ["find"]),
      on("requestRecords", ["find"]),
      on("requestAnswers", ["find"]),
      on("requestDecisions", ["find"]),
      on("requestNotes", ["find"]),
    ],
    hrPeopleAdmin: [
      on("auditEvents", ["insert"]),
      on("departments", ["find"]),
      on("locations", ["find"]),
      on("memberships", ["find", "insert", "update"]),
      // No factorTrust action: an update grant would cover trustedFactorIds too.
      on("orgGuards", ["find", "update"]),
      on("passwordExpiryUses", ["insert"]),
      // Insert only, and nothing at all on the grants: the code check reads them as the app.
      on("enrolmentGrantUses", ["insert"]),
      on("people", ["find", "insert", "update"]),
      on("permissions", ["find"]),
    ],
    hrProvisioner: [
      // Collection options only, to refuse writes before migration 4 (never documents).
      on("", ["listCollections"]),
      on("auditEvents", ["insert"]),
      on("factorTrust", ["find", "insert", "update"]),
      on("departments", ["find"]),
      // Insert-only: no role may change or remove a grant once issued.
      on("enrolmentGrants", ["find", "insert"]),
      // Read as context for confirming an enrolment; never written.
      on("enrolmentGrantUses", ["find"]),
      on("locations", ["find"]),
      on("memberships", ["find", "insert", "update"]),
      on("orgGuards", ["find", "update"]),
      on("people", ["find", "insert", "update"]),
      on("permissions", ["find", "insert", "update"]),
    ],
    hrAdmin: [
      on("", [
        "collMod",
        "createCollection",
        "createIndex",
        "dropIndex",
        "listCollections",
        "listIndexes",
        "listSearchIndexes",
      ]),
      on("auditEvents", ["find"]),
      on("contentEvents", ["find"]),
      on("departments", ["find"]),
      on("enrolmentGrants", ["find"]),
      on("enrolmentGrantUses", ["find"]),
      on("exampleItems", ["find"]),
      on("faqVersions", ["find"]),
      on("faqs", ["find"]),
      on("factorTrust", ["find"]),
      on("indexerState", ["find"]),
      on("knowledgeChunks", [
        "createSearchIndexes",
        "dropSearchIndex",
        "find",
        "updateSearchIndex",
      ]),
      on("locations", ["find"]),
      on("memberships", ["find"]),
      on("orgGuards", ["find", "insert"]),
      on("passwordExpiryUses", ["find"]),
      on("people", ["find"]),
      on("permissions", ["find"]),
      on("policies", ["find"]),
      on("policyVersions", ["find"]),
      on("schemaMigrationLocks", ["find", "insert", "remove", "update"]),
      on("schemaMigrations", ["find", "insert"]),
      on("questions", ["find"]),
      on("questionTexts", ["find"]),
      on("questionGroups", ["find"]),
      on("openKeys", ["find"]),
      on("dailyAsks", ["find"]),
      on("questionVectors", [
        "createSearchIndexes",
        "dropSearchIndex",
        "find",
        "updateSearchIndex",
      ]),
      on("forms", ["find"]),
      on("formVersions", ["find"]),
      on("requestDrafts", ["find"]),
      on("requestRecords", ["find"]),
      on("requestAnswers", ["find"]),
      on("requestDecisions", ["find"]),
      on("requestNotes", ["find"]),
      on("requests", ["find"]),
      on("dailyCounts", ["find"]),
      on("requestEvents", ["find"]),
      on("notifications", ["find"]),
      on("notificationReads", ["find"]),
      on("notifierState", ["find"]),
      on("retentionState", ["find"]),
      on("questionEvents", ["find"]),
      on("faqSuggestions", ["find"]),
      on("faqSuggestionTexts", ["find"]),
      on("faqSuggestionWithdrawals", ["find"]),
      on("suggestionCounts", ["find"]),
      on("suggestionEvents", ["find"]),
      on("accessEvents", ["find"]),
    ],
    hrContentAdmin: [
      on("auditEvents", ["insert"]),
      on("contentEvents", ["insert"]),
      on("departments", ["find"]),
      on("faqs", ["find", "insert", "update"]),
      // Insert and read only: FAQ history is never rewritten.
      on("faqVersions", ["find", "insert"]),
      // Read only: to check a form an FAQ links to; never written here.
      on("forms", ["find"]),
      on("memberships", ["find"]),
      on("people", ["find"]),
      on("policies", ["find", "insert", "update"]),
      // Insert and read only: a published version can never be changed or removed.
      on("policyVersions", ["find", "insert"]),
    ],
    // Reads content and follows the outbox; writes only the chunks and its own state.
    hrIndexer: [
      on("contentEvents", ["changeStream", "find"]),
      on("faqs", ["find"]),
      on("indexerState", ["find", "insert", "remove", "update"]),
      on("knowledgeChunks", ["find", "insert", "remove", "update"]),
      on("policies", ["find"]),
      on("policyVersions", ["find"]),
    ],
    // Words and vectors are inserted and never changed; nothing is removed but a resolved group's
    // open key, so words, askers and vectors leave only by the TTL.
    hrQuestions: [
      on("auditEvents", ["insert"]),
      on("dailyAsks", ["find", "insert", "update"]),
      on("memberships", ["find"]),
      on("openKeys", ["find", "insert", "remove"]),
      on("people", ["find"]),
      on("questionGroups", ["find", "insert", "update"]),
      on("questionTexts", ["find", "insert"]),
      on("questionVectors", ["find", "insert"]),
      on("questions", ["find", "insert", "update"]),
    ],
    // A submitted request's outline, answers, decisions and notes are inserted and never changed
    // or removed; only drafts are removed.
    hrRequests: [
      on("auditEvents", ["insert"]),
      on("dailyCounts", ["find", "insert", "update"]),
      on("formVersions", ["find"]),
      on("forms", ["find"]),
      on("memberships", ["find"]),
      on("orgGuards", ["find", "update"]),
      on("people", ["find"]),
      on("requestAnswers", ["find", "insert"]),
      on("requestDecisions", ["find", "insert"]),
      on("requestDrafts", ["find", "insert", "remove", "update"]),
      on("requestEvents", ["find", "insert"]),
      on("requestNotes", ["find", "insert"]),
      on("requestRecords", ["find", "insert"]),
      on("requests", ["find", "insert", "update"]),
    ],
    // The only writer of forms; versions are inserted and never changed. Departments are read only.
    hrFormPublisher: [
      on("auditEvents", ["insert"]),
      on("departments", ["find"]),
      on("formVersions", ["find", "insert"]),
      on("forms", ["find", "insert", "update"]),
    ],
    // Dates answers and notes for the TTL and removes leftover drafts; inserts nothing.
    hrRetention: [
      on("memberships", ["find"]),
      on("people", ["find"]),
      on("requestAnswers", ["find", "update"]),
      on("requestDecisions", ["find"]),
      on("requestDrafts", ["find", "remove"]),
      on("requestNotes", ["find", "update"]),
      on("requestRecords", ["find"]),
      on("requests", ["find"]),
    ],
  };
}

describe("custom roles", () => {
  it("are exactly the roles the expectation covers", () => {
    expect(roleSpecs.map((spec) => spec.name).sort()).toEqual(
      Object.keys(expectedPrivileges(db.name)).sort(),
    );
  });

  it.each(roleSpecs.map((spec) => [spec.name, spec] as const))(
    "%s has exactly the expected privileges and inherits no role",
    async (name, spec) => {
      const info = await root.command({ rolesInfo: name, showPrivileges: true });
      const [role] = info.roles as RoleInfo[];
      const expected = normalise(expectedPrivileges(db.name)[name]);

      expect(normalise(role.privileges)).toEqual(expected);
      expect(privilegesFor(db.name, spec)).toEqual(expected);
      expect(role.roles).toEqual([]);
      expect(role.inheritedRoles).toEqual([]);
    },
  );

  it.each([collections.passwordExpiryUses, collections.enrolmentGrantUses])(
    "lets only the people admin insert into %s, and no role change or remove a use",
    async (uses) => {
      const writers = [];
      for (const spec of roleSpecs) {
        const info = await root.command({ rolesInfo: spec.name, showPrivileges: true });
        const [role] = info.roles as RoleInfo[];
        for (const privilege of role.privileges) {
          const onUses = ["", uses].includes(privilege.resource.collection);
          const writes = privilege.actions.filter((a) =>
            ["insert", "update", "remove"].includes(a),
          );
          if (onUses && writes.length > 0) writers.push([spec.name, writes.sort()]);
        }
      }
      expect(writers).toEqual([["hrPeopleAdmin", ["insert"]]]);
    },
  );

  it("lets only the migration role list search indexes, and change them only on the chunks and question vectors", async () => {
    const holders = [];
    for (const spec of roleSpecs) {
      for (const grant of spec.grants) {
        const actions = grant.actions.filter((a) => /SearchIndex/.test(a));
        if (actions.length > 0) holders.push([spec.name, grant.collection, [...actions].sort()]);
      }
    }
    expect(holders).toEqual([
      ["hrAdmin", null, ["listSearchIndexes"]],
      [
        "hrAdmin",
        collections.knowledgeChunks,
        ["createSearchIndexes", "dropSearchIndex", "updateSearchIndex"],
      ],
      [
        "hrAdmin",
        collections.questionVectors,
        ["createSearchIndexes", "dropSearchIndex", "updateSearchIndex"],
      ],
    ]);
  });

  it("gives each user exactly one role", async () => {
    const info = await root.command({
      usersInfo: [
        userNames.app,
        userNames.peopleAdmin,
        userNames.provisioner,
        userNames.admin,
        userNames.contentAdmin,
        userNames.indexer,
        userNames.questions,
        userNames.requests,
        userNames.forms,
        userNames.retention,
      ],
    });
    const roles = Object.fromEntries(
      (info.users as { user: string; roles: unknown[] }[]).map((user) => [user.user, user.roles]),
    );

    expect(roles).toEqual({
      [userNames.app]: [{ role: appRole.name, db: db.name }],
      [userNames.peopleAdmin]: [{ role: peopleAdminRole.name, db: db.name }],
      [userNames.provisioner]: [{ role: provisionerRole.name, db: db.name }],
      [userNames.admin]: [{ role: adminRole.name, db: db.name }],
      [userNames.contentAdmin]: [{ role: contentAdminRole.name, db: db.name }],
      [userNames.indexer]: [{ role: indexerRole.name, db: db.name }],
      [userNames.questions]: [{ role: questionsRole.name, db: db.name }],
      [userNames.requests]: [{ role: requestsRole.name, db: db.name }],
      [userNames.forms]: [{ role: formPublisherRole.name, db: db.name }],
      [userNames.retention]: [{ role: retentionRole.name, db: db.name }],
    });
  });

  it("lets only the indexer write the searchable chunks", async () => {
    const writers = [];
    for (const spec of roleSpecs) {
      for (const grant of spec.grants) {
        const onChunks = (
          [null, collections.knowledgeChunks, collections.indexerState] as (string | null)[]
        ).includes(grant.collection);
        const writes = grant.actions.filter((a) => ["insert", "update", "remove"].includes(a));
        if (onChunks && writes.length > 0) writers.push([spec.name, grant.collection]);
      }
    }
    expect(writers).toEqual([
      ["hrIndexer", collections.knowledgeChunks],
      ["hrIndexer", collections.indexerState],
    ]);
  });
});

describe("the indexer user", () => {
  let indexer: Db;
  beforeAll(async () => {
    indexer = await db.as("indexer");
  });

  it.each([
    collections.policies,
    collections.policyVersions,
    collections.faqs,
    collections.faqVersions,
    collections.contentEvents,
    collections.auditEvents,
  ])("cannot write %s", async (name) => {
    await expect(indexer.collection(name).insertOne({})).rejects.toMatchObject(unauthorized);
    await expect(indexer.collection(name).updateOne({}, { $set: { x: 1 } })).rejects.toMatchObject(
      unauthorized,
    );
    await expect(indexer.collection(name).deleteOne({})).rejects.toMatchObject(unauthorized);
  });

  it.each([
    collections.faqVersions,
    collections.people,
    collections.memberships,
    collections.auditEvents,
  ])("cannot read %s", async (name) => {
    await expect(indexer.collection(name).findOne({})).rejects.toMatchObject(unauthorized);
  });

  it("cannot change schema or indexes", async () => {
    await expect(
      indexer.collection(collections.knowledgeChunks).createIndex({ text: 1 }),
    ).rejects.toMatchObject(unauthorized);
    await expect(
      indexer.command({ collMod: collections.knowledgeChunks, validator: {} }),
    ).rejects.toMatchObject(unauthorized);
    await expect(indexer.collection(collections.knowledgeChunks).drop()).rejects.toMatchObject(
      unauthorized,
    ); // Nor the search indexes: the vector index belongs to migrations, which run as the admin.
    await expect(
      indexer.collection(collections.knowledgeChunks).createSearchIndex({
        name: "indexer_vector",
        type: "vectorSearch",
        definition: {
          fields: [{ type: "vector", path: "embedding", numDimensions: 2, similarity: "cosine" }],
        },
      }),
    ).rejects.toMatchObject(unauthorized);
  });

  it("cannot watch any collection but the outbox", async () => {
    const stream = indexer.collection(collections.faqs).watch();
    await expect(stream.tryNext()).rejects.toMatchObject(unauthorized);
    await stream.close();
  });
});

describe("the question user", () => {
  let questions: Db;
  beforeAll(async () => {
    questions = await db.as("questions");
  });

  it.each([
    collections.questions,
    collections.questionTexts,
    collections.questionGroups,
    collections.questionVectors,
  ])("cannot remove from %s", async (name) => {
    await expect(questions.collection(name).deleteOne({})).rejects.toMatchObject(unauthorized);
  });

  it("cannot change a question's words or asker", async () => {
    await expect(
      questions.collection(collections.questionTexts).updateOne({}, { $set: { text: "edited" } }),
    ).rejects.toMatchObject(unauthorized);
  });

  it("cannot change a question's vector, nor its expiry", async () => {
    await expect(
      questions
        .collection(collections.questionVectors)
        .updateOne({}, { $set: { expiresAt: new Date(8.64e15) } }),
    ).rejects.toMatchObject(unauthorized);
  });

  it.each([
    collections.faqs,
    collections.faqVersions,
    collections.policies,
    collections.policyVersions,
    collections.knowledgeChunks,
    collections.permissions,
  ])("cannot read %s", async (name) => {
    await expect(questions.collection(name).findOne({})).rejects.toMatchObject(unauthorized);
  });

  it("cannot write people or memberships, which it reads to check the asker", async () => {
    for (const name of [collections.people, collections.memberships]) {
      await expect(questions.collection(name).insertOne({})).rejects.toMatchObject(unauthorized);
      await expect(
        questions.collection(name).updateOne({}, { $set: { x: 1 } }),
      ).rejects.toMatchObject(unauthorized);
    }
  });
});

describe("the question collections", () => {
  it.each([
    collections.questions,
    collections.questionTexts,
    collections.questionGroups,
    collections.openKeys,
    collections.dailyAsks,
    collections.questionVectors,
  ])("cannot be written by the application, the indexer or the content admin: %s", async (name) => {
    for (const user of ["app", "indexer", "contentAdmin"] as const) {
      const as = await db.as(user);
      await expect(as.collection(name).insertOne({})).rejects.toMatchObject(unauthorized);
      await expect(
        as.collection(name).updateOne({}, { $set: { x: 1 } }, { upsert: true }),
      ).rejects.toMatchObject(unauthorized);
      await expect(as.collection(name).deleteOne({})).rejects.toMatchObject(unauthorized);
    }
  });

  it.each([collections.openKeys, collections.dailyAsks, collections.questionVectors])(
    "cannot be read by the application: %s",
    async (name) => {
      await expect(app.collection(name).findOne({})).rejects.toMatchObject(unauthorized);
    },
  );

  it("cannot be searched by meaning by the application or any user but the question user", async () => {
    // A vector search needs only read access, so the vectors are readable by no other user.
    const search = (as: Db) =>
      as
        .collection(collections.questionVectors)
        .aggregate([
          {
            $vectorSearch: {
              index: "question_vector",
              path: "embedding",
              queryVector: Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)),
              numCandidates: 10,
              limit: 10,
            },
          },
        ])
        .toArray();
    for (const user of ["app", "indexer", "contentAdmin", "peopleAdmin", "provisioner"] as const) {
      await expect(search(await db.as(user))).rejects.toMatchObject(unauthorized);
    }
  });
});

const readable = [
  collections.departments,
  collections.locations,
  collections.people,
  collections.memberships,
  collections.knowledgeChunks,
];

describe("the application user", () => {
  it.each(readable)("can read %s", async (name) => {
    await expect(app.collection(name).find({}).toArray()).resolves.toEqual([]);
  });

  it.each(readable)("cannot insert into, update or delete from %s", async (name) => {
    const collection = app.collection(name);
    await expect(collection.insertOne({ code: "PROBE" })).rejects.toMatchObject(unauthorized);
    await expect(
      collection.updateOne({}, { $set: { version: 2 } }, { upsert: true }),
    ).rejects.toMatchObject(unauthorized);
    await expect(collection.deleteOne({})).rejects.toMatchObject(unauthorized);
  });

  // Run on people, which the user can read, to show that read access grants no schema rights.
  it("cannot drop a collection it can read", async () => {
    await expect(app.collection(collections.people).drop()).rejects.toMatchObject(unauthorized);
  });

  it("cannot create indexes on a collection it can read", async () => {
    await expect(
      app.collection(collections.people).createIndex({ jobTitle: 1 }),
    ).rejects.toMatchObject(unauthorized);
  });

  it("cannot create or update a search index on the chunks it can read", async () => {
    const chunks = app.collection(collections.knowledgeChunks);
    await expect(
      chunks.createSearchIndex({ name: "probe", definition: { mappings: { dynamic: true } } }),
    ).rejects.toMatchObject(unauthorized);
    await expect(
      chunks.updateSearchIndex("chunk_keyword", { mappings: { dynamic: true } }),
    ).rejects.toMatchObject(unauthorized);
  });

  it("cannot change the validator of a collection it can read", async () => {
    await expect(app.command({ collMod: collections.people, validator: {} })).rejects.toMatchObject(
      unauthorized,
    );
  });

  it("cannot read or write the example collection", async () => {
    const items = app.collection(collections.exampleItems);
    await expect(items.findOne({})).rejects.toMatchObject(unauthorized);
    await expect(
      items.insertOne({ title: "Probe", status: "draft", createdAt: new Date() }),
    ).rejects.toMatchObject(unauthorized);
  });

  it("cannot read the migration records", async () => {
    await expect(app.collection(collections.schemaMigrations).findOne({})).rejects.toMatchObject(
      unauthorized,
    );
  });

  it("cannot read another database", async () => {
    const other = db.rootClient.db(`${db.name}_other`);
    await other.collection("documents").insertOne({ note: "not for the app user" });
    try {
      await expect(
        app.client.db(other.databaseName).collection("documents").findOne({}),
      ).rejects.toMatchObject(unauthorized);
    } finally {
      await other.dropDatabase();
    }
  });

  it("cannot create users", async () => {
    await expect(
      app.command({ createUser: "intruder", pwd: "intruder-password", roles: [] }),
    ).rejects.toMatchObject(unauthorized);
  });
});

describe("the migration user", () => {
  it("can create and drop indexes", async () => {
    const items = admin.collection(collections.exampleItems);
    await items.createIndex({ createdAt: 1 }, { name: "probe_createdAt" });
    await items.dropIndex("probe_createdAt");
  });

  it.each([collections.exampleItems, collections.people])(
    "cannot write documents in %s",
    async (name) => {
      await expect(
        admin.collection(name).insertOne({ title: "Written by migrations" }),
      ).rejects.toMatchObject(unauthorized);
    },
  );

  it("cannot create users", async () => {
    await expect(
      admin.command({ createUser: "intruder", pwd: "intruder-password", roles: [] }),
    ).rejects.toMatchObject(unauthorized);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
