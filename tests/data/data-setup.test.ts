import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { createMongoClient } from "@/lib/data/internal/connection";

import {
  appConnection,
  assertSetupTarget,
  commandConnections,
  indexerConnection,
  passwordKeys,
  passwordsIn,
  provisionerConnection,
  writeAppUrls,
  writeCommandUrls,
  writeIndexerUrl,
  writeProvisionerUrl,
} from "@/lib/data/internal/run-setup";
import { dropTestDatabase, setUpDatabase } from "@/lib/data/internal/setup";

import { rootUrlFromEnvironment } from "./environment";
import { createTestDatabase, testDatabaseName } from "./support";

const file = (name: string) => join(mkdtempSync(join(tmpdir(), "hr-setup-")), name);

describe("data:setup's passwords", () => {
  it("are generated into the file once, owner-only, and kept on later runs", () => {
    const path = file(".env.data");
    writeFileSync(path, "MONGODB_ROOT_PASSWORD=root-password-value-long-enough\n");

    const first = passwordsIn(path);
    const second = passwordsIn(path);

    expect(second).toEqual(first);
    expect(Object.values(first).every((value) => value.length >= 30)).toBe(true);
    const text = readFileSync(path, "utf8");
    expect(text).toContain("MONGODB_ROOT_PASSWORD=root-password-value-long-enough");
    for (const key of Object.values(passwordKeys)) {
      expect(text.match(new RegExp(`^${key}=`, "gm"))).toHaveLength(1);
    }
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("go only into .env.data; .env.local gets the application's connection strings", () => {
    const path = file(".env.local");
    writeFileSync(path, "SUPABASE_URL=http://127.0.0.1:54321\nMONGODB_URL=old\n");
    const passwords = {
      appPassword: "a1",
      peopleAdminPassword: "p1",
      adminPassword: "m1",
      provisionerPassword: "v1",
      contentAdminPassword: "c1",
      indexerPassword: "x1",
      questionsPassword: "q1",
      requestsPassword: "r1",
      formsPassword: "f1",
      retentionPassword: "t1",
      notifierPassword: "n1",
      noticesPassword: "o1",
      suggestionsPassword: "s1",
      accessLogPassword: "l1",
    };

    writeAppUrls(path, appConnection("hr_operations", passwords, "27018"));

    const text = readFileSync(path, "utf8");
    expect(text).toContain("SUPABASE_URL=http://127.0.0.1:54321");
    expect(text).toMatch(/^MONGODB_URL=mongodb:\/\/hr-app:a1@127\.0\.0\.1:27018\/\?/m);
    expect(text).toMatch(/^MONGODB_PEOPLE_ADMIN_URL=mongodb:\/\/hr-people-admin:p1@/m);
    expect(text).toMatch(/^MONGODB_CONTENT_ADMIN_URL=mongodb:\/\/hr-content-admin:c1@/m);
    expect(text).toMatch(/^MONGODB_QUESTIONS_URL=mongodb:\/\/hr-questions:q1@/m);
    expect(text).toMatch(/^MONGODB_REQUESTS_URL=mongodb:\/\/hr-requests:r1@/m);
    expect(text).toMatch(/^MONGODB_NOTICES_URL=mongodb:\/\/hr-notices:o1@/m);
    expect(text).toMatch(/^MONGODB_SUGGESTIONS_URL=mongodb:\/\/hr-suggestions:s1@/m);
    expect(text).toMatch(/^MONGODB_ACCESS_LOG_URL=mongodb:\/\/hr-access-log:l1@/m);
    expect(text).not.toContain("MONGODB_URL=old");
    // The migration user's password is never written where the application reads it.
    expect(text).not.toContain("m1");
    // Nor the provisioner's, which grants people.manage.
    expect(text).not.toContain("v1");
    expect(text).not.toContain("PROVISIONER");
    // Nor the indexer's, which only the indexer process uses.
    expect(text).not.toContain("x1");
    expect(text).not.toContain("INDEXER");
    // Nor the form publisher's or the retention command's, which only the command line uses.
    expect(text).not.toContain("f1");
    expect(text).not.toContain("t1");
    expect(text).not.toContain("FORMS");
    expect(text).not.toContain("RETENTION");
    // Nor the notifier's, which only the notifier process uses.
    expect(text).not.toContain("n1");
    expect(text).not.toContain("NOTIFIER");
    expect(text).not.toMatch(/PASSWORD=/);
  });

  it("include the provisioner's, required, with its connection string in .env.data only", () => {
    expect(passwordKeys.provisionerPassword).toBe("MONGODB_PROVISIONER_PASSWORD");
    const path = file(".env.data");
    writeFileSync(path, "MONGODB_ROOT_PASSWORD=root-password-value-long-enough\n");
    const passwords = passwordsIn(path);
    expect(passwords.provisionerPassword.length).toBeGreaterThanOrEqual(30);

    const url = provisionerConnection("hr_operations", passwords, "27018");
    writeProvisionerUrl(path, url);
    writeProvisionerUrl(path, url);

    const text = readFileSync(path, "utf8");
    expect(text.match(/^MONGODB_PROVISIONER_URL=/gm)).toHaveLength(1);
    expect(text).toMatch(/^MONGODB_PROVISIONER_URL=mongodb:\/\/hr-provisioner:/m);
    expect(text).toContain("MONGODB_ROOT_PASSWORD=root-password-value-long-enough");
    expect(passwordsIn(path)).toEqual(passwords);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("data:setup's indexer password", () => {
  it("is required, with its connection string in .env.data only", () => {
    expect(passwordKeys.indexerPassword).toBe("MONGODB_INDEXER_PASSWORD");
    const path = file(".env.data");
    writeFileSync(path, "MONGODB_ROOT_PASSWORD=root-password-value-long-enough\n");
    const passwords = passwordsIn(path);
    expect(passwords.indexerPassword.length).toBeGreaterThanOrEqual(30);

    const url = indexerConnection("hr_operations", passwords, "27018");
    writeIndexerUrl(path, url);
    writeIndexerUrl(path, url);

    const text = readFileSync(path, "utf8");
    expect(text.match(/^MONGODB_INDEXER_URL=/gm)).toHaveLength(1);
    expect(text).toMatch(/^MONGODB_INDEXER_URL=mongodb:\/\/hr-indexer:/m);
    expect(passwordsIn(path)).toEqual(passwords);
  });
});

describe("data:setup's notifier and service passwords", () => {
  it("are generated, with the notifier's connection string in .env.data beside the commands'", () => {
    expect(passwordKeys.notifierPassword).toBe("MONGODB_NOTIFIER_PASSWORD");
    expect(passwordKeys.noticesPassword).toBe("MONGODB_NOTICES_PASSWORD");
    expect(passwordKeys.suggestionsPassword).toBe("MONGODB_SUGGESTIONS_PASSWORD");
    expect(passwordKeys.accessLogPassword).toBe("MONGODB_ACCESS_LOG_PASSWORD");
    const path = file(".env.data");
    writeFileSync(path, "MONGODB_ROOT_PASSWORD=root-password-value-long-enough\n");
    const passwords = passwordsIn(path);
    for (const key of [
      "notifierPassword",
      "noticesPassword",
      "suggestionsPassword",
      "accessLogPassword",
    ] as const) {
      expect(passwords[key].length).toBeGreaterThanOrEqual(30);
    }

    writeCommandUrls(path, commandConnections("hr_operations", passwords, "27018"));
    writeCommandUrls(path, commandConnections("hr_operations", passwords, "27018"));

    const text = readFileSync(path, "utf8");
    expect(text.match(/^MONGODB_NOTIFIER_URL=/gm)).toHaveLength(1);
    expect(text).toMatch(/^MONGODB_NOTIFIER_URL=mongodb:\/\/hr-notifier:/m);
    // The web services' strings go to .env.local, never here.
    expect(text).not.toMatch(/^MONGODB_(NOTICES|SUGGESTIONS|ACCESS_LOG)_URL=/m);
    expect(passwordsIn(path)).toEqual(passwords);
  });
});

describe("data:setup's target", () => {
  const local = "mongodb://root:secret@127.0.0.1:27018/?directConnection=true";
  const remote = "mongodb://root:secret@db.example.com:27017/?tls=true";

  it("is the local container unless --allow-remote is given", () => {
    expect(() => assertSetupTarget(local, {}, false)).not.toThrow();
    expect(() => assertSetupTarget(remote, {}, false)).toThrow(/--allow-remote/);
    expect(() => assertSetupTarget(remote, {}, true)).not.toThrow();
  });

  it("is refused in production, even locally and with --allow-remote", () => {
    expect(() => assertSetupTarget(local, { NODE_ENV: "production" }, true)).toThrow(/production/);
  });
});

describe("dropping a test suite's database", () => {
  it.each(["hr_operations", "hr_integration", "hr_integration_x1", "test_people_ab12cd34", ""])(
    "refuses %j, which is not a per-run test database",
    async (name) => {
      await expect(dropTestDatabase("mongodb://unused", name)).rejects.toThrow(/per-run database/);
    },
  );
});

describe("data:setup end to end", () => {
  it.each(["notifierPassword", "noticesPassword", "suggestionsPassword", "accessLogPassword"])(
    "refuses to set up without %s",
    async (key) => {
      const options = {
        rootUrl: "mongodb://unused",
        database: "hr_operations",
        appPassword: "a",
        peopleAdminPassword: "p",
        adminPassword: "m",
        provisionerPassword: "v",
        contentAdminPassword: "c",
        indexerPassword: "x",
        questionsPassword: "q",
        requestsPassword: "r",
        formsPassword: "f",
        retentionPassword: "t",
        notifierPassword: "n",
        noticesPassword: "o",
        suggestionsPassword: "s",
        accessLogPassword: "l",
      };
      await expect(setUpDatabase({ ...options, [key]: "" })).rejects.toThrow(new RegExp(key));
    },
  );

  it("refuses to set up without the provisioner's password", async () => {
    const withoutProvisioner = {
      rootUrl: "mongodb://unused",
      database: "hr_operations",
      appPassword: "a",
      peopleAdminPassword: "p",
      adminPassword: "m",
      contentAdminPassword: "c",
      indexerPassword: "x",
      questionsPassword: "q",
      requestsPassword: "r",
      formsPassword: "f",
      retentionPassword: "t",
      notifierPassword: "n",
      noticesPassword: "o",
      suggestionsPassword: "s",
      accessLogPassword: "l",
    };
    await expect(setUpDatabase(withoutProvisioner as never)).rejects.toThrow(/provisionerPassword/);
    await expect(setUpDatabase({ ...withoutProvisioner, provisionerPassword: "" })).rejects.toThrow(
      /provisionerPassword/,
    );
  });

  it("refuses to set up without the content admin's password", async () => {
    const options = {
      rootUrl: "mongodb://unused",
      database: "hr_operations",
      appPassword: "a",
      peopleAdminPassword: "p",
      adminPassword: "m",
      provisionerPassword: "v",
      indexerPassword: "x",
      questionsPassword: "q",
      requestsPassword: "r",
      formsPassword: "f",
      retentionPassword: "t",
      notifierPassword: "n",
      noticesPassword: "o",
      suggestionsPassword: "s",
      accessLogPassword: "l",
    };
    await expect(setUpDatabase(options as never)).rejects.toThrow(/contentAdminPassword/);
    await expect(setUpDatabase({ ...options, contentAdminPassword: "" })).rejects.toThrow(
      /contentAdminPassword/,
    );
  });

  it("refuses to set up without the indexer's password", async () => {
    const options = {
      rootUrl: "mongodb://unused",
      database: "hr_operations",
      appPassword: "a",
      peopleAdminPassword: "p",
      adminPassword: "m",
      provisionerPassword: "v",
      contentAdminPassword: "c",
      questionsPassword: "q",
      requestsPassword: "r",
      formsPassword: "f",
      retentionPassword: "t",
      notifierPassword: "n",
      noticesPassword: "o",
      suggestionsPassword: "s",
      accessLogPassword: "l",
    };
    await expect(setUpDatabase(options as never)).rejects.toThrow(/indexerPassword/);
    await expect(setUpDatabase({ ...options, indexerPassword: "" })).rejects.toThrow(
      /indexerPassword/,
    );
  });

  it("refuses to set up without the question user's password", async () => {
    const options = {
      rootUrl: "mongodb://unused",
      database: "hr_operations",
      appPassword: "a",
      peopleAdminPassword: "p",
      adminPassword: "m",
      provisionerPassword: "v",
      contentAdminPassword: "c",
      indexerPassword: "x",
      requestsPassword: "r",
      formsPassword: "f",
      retentionPassword: "t",
      notifierPassword: "n",
      noticesPassword: "o",
      suggestionsPassword: "s",
      accessLogPassword: "l",
    };
    await expect(setUpDatabase(options as never)).rejects.toThrow(/questionsPassword/);
    await expect(setUpDatabase({ ...options, questionsPassword: "" })).rejects.toThrow(
      /questionsPassword/,
    );
  });

  it("refuses to set up without the request, form or retention user's password", async () => {
    const options = {
      rootUrl: "mongodb://unused",
      database: "hr_operations",
      appPassword: "a",
      peopleAdminPassword: "p",
      adminPassword: "m",
      provisionerPassword: "v",
      contentAdminPassword: "c",
      indexerPassword: "x",
      questionsPassword: "q",
      requestsPassword: "r",
      formsPassword: "f",
      retentionPassword: "t",
      notifierPassword: "n",
      noticesPassword: "o",
      suggestionsPassword: "s",
      accessLogPassword: "l",
    };
    for (const key of ["requestsPassword", "formsPassword", "retentionPassword"] as const) {
      await expect(setUpDatabase({ ...options, [key]: "" })).rejects.toThrow(new RegExp(key));
    }
  });

  it(
    "writes the provisioner's connection into .env.data, and nothing of it into .env.local",
    { timeout: 60_000 },
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "hr-setup-run-"));
      const database = testDatabaseName(fileURLToPath(import.meta.url), "run");
      const rootUrl = rootUrlFromEnvironment();
      writeFileSync(join(directory, ".env.data"), "MONGODB_ROOT_PASSWORD=unused-in-this-run\n");
      const root = createMongoClient(rootUrl);
      try {
        const run = spawnSync(
          process.execPath,
          [
            "--experimental-transform-types",
            "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
            "--disable-warning=ExperimentalWarning",
            join(process.cwd(), "src/lib/data/internal/run-setup.ts"),
          ],
          {
            cwd: directory,
            encoding: "utf8",
            env: {
              PATH: process.env.PATH,
              NODE_ENV: "test",
              MONGODB_ROOT_URL: rootUrl,
              MONGODB_DATABASE: database,
              HR_DATA_PORT: new URL(rootUrl).port || "27018",
            },
          },
        );
        expect(run.stderr).toBe("");
        expect(run.status).toBe(0);

        const data = readFileSync(join(directory, ".env.data"), "utf8");
        const local = readFileSync(join(directory, ".env.local"), "utf8");
        const url = /^MONGODB_PROVISIONER_URL=(.+)$/m.exec(data)?.[1];
        expect(url).toMatch(/^mongodb:\/\/hr-provisioner:/);
        expect(data).toMatch(/^MONGODB_PROVISIONER_PASSWORD=/m);
        expect(local).not.toContain("PROVISIONER");
        expect(local).not.toContain("hr-provisioner");
        expect(data).toMatch(/^MONGODB_INDEXER_URL=mongodb:\/\/hr-indexer:/m);
        expect(local).not.toContain("INDEXER");
        expect(local).not.toContain("hr-indexer");
        expect(local).toMatch(/^MONGODB_REQUESTS_URL=mongodb:\/\/hr-requests:/m);
        expect(data).toMatch(/^MONGODB_FORMS_URL=mongodb:\/\/hr-forms:/m);
        expect(data).toMatch(/^MONGODB_RETENTION_URL=mongodb:\/\/hr-retention:/m);
        for (const secretOnly of ["FORMS", "hr-forms", "RETENTION", "hr-retention"]) {
          expect(local).not.toContain(secretOnly);
        }

        // The written connection string signs in as the provisioner, and as nobody else.
        const provisioner = createMongoClient(url!);
        try {
          const status = await provisioner.db(database).command({ connectionStatus: 1 });
          expect(status.authInfo.authenticatedUsers).toEqual([
            { user: "hr-provisioner", db: database },
          ]);
        } finally {
          await provisioner.close();
        }
      } finally {
        const db = root.db(database);
        await db.dropDatabase();
        await db.command({ dropAllUsersFromDatabase: 1 });
        await db.command({ dropAllRolesFromDatabase: 1 });
        await root.close();
      }
    },
  );
});

describe("a test database whose setup fails partway", () => {
  it("is dropped with its users and roles, and the setup's own error is thrown", async () => {
    const root = createMongoClient(rootUrlFromEnvironment());
    const names = async () =>
      (await root.db("admin").admin().listDatabases({ nameOnly: true })).databases
        .map((database) => database.name)
        .filter((name) => name.startsWith("test_data_setup_partial_"));
    try {
      const before = await names();
      const failing = {
        id: 1,
        name: "a migration that fails after writing",
        async up(db: { collection: (name: string) => { insertOne: (doc: object) => unknown } }) {
          await db.collection("partial").insertOne({ made: true });
          throw new Error("planned failure");
        },
      };
      await expect(
        createTestDatabase(import.meta.url, { tag: "partial", migrations: [failing as never] }),
      ).rejects.toThrow(/Migration 1 .* failed/);
      expect(await names()).toEqual(before);
      const users = await root
        .db("admin")
        .collection("system.users")
        .countDocuments({ db: { $regex: "^test_data_setup_partial_" } });
      expect(users).toBe(0);
    } finally {
      await root.close();
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
