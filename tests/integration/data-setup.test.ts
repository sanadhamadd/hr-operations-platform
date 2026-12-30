import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

/**
 * Runs data:setup into a temporary settings file, reads it and deletes it at once: it holds four
 * connection strings, the provisioner's among them.
 */
function setUp(database: string) {
  const directory = mkdtempSync(join(tmpdir(), "hr-data-setup-"));
  const file = join(directory, "settings.json");
  try {
    const output = execFileSync(
      "npm",
      ["run", "--silent", "data:setup", "--", "--generate-into", file],
      {
        env: { ...process.env, MONGODB_DATABASE: database },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return {
      output,
      mode: statSync(file).mode,
      settings: JSON.parse(readFileSync(file, "utf8")) as Record<string, string>,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("npm run data:setup", () => {
  const database = `hr_setup_${process.pid}`;

  afterAll(() => {
    execFileSync("npm", ["run", "--silent", "data:setup", "--", "--drop-test-database"], {
      env: { ...process.env, MONGODB_DATABASE: database },
      stdio: ["ignore", "pipe", "pipe"],
    });
  });

  it("prepares a database, applies the migrations, and writes the suite's settings", () => {
    const { output, mode, settings } = setUp(database);

    expect(output).toMatch(new RegExp(`Set up ${database}: .*migrations [0-9, ]+ applied`));
    // The provisioner's, the indexer's, the notifier's, the form publisher's and the retention
    // command's URLs are for the suite's fixtures and commands; global-setup copies only named keys
    // to the app, and never these.
    expect(Object.keys(settings).sort()).toEqual([
      "accessLogUrl",
      "appUrl",
      "contentAdminUrl",
      "database",
      "formsUrl",
      "indexerUrl",
      "noticesUrl",
      "notifierUrl",
      "peopleAdminUrl",
      "provisionerUrl",
      "questionsUrl",
      "requestsUrl",
      "retentionUrl",
      "suggestionsUrl",
    ]);
    expect(mode & 0o777).toBe(0o600);
    // No connection string, and so no password, reaches the output.
    expect(output).not.toContain("mongodb://");
  });

  it("is idempotent: a second run has nothing left to migrate", () => {
    expect(setUp(database).output).toContain("no pending migrations");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
