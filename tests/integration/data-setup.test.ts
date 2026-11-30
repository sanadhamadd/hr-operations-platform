import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

function setUp(database: string) {
  const file = join(mkdtempSync(join(tmpdir(), "hr-data-setup-")), "settings.json");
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
    file,
    settings: JSON.parse(readFileSync(file, "utf8")) as Record<string, string>,
  };
}

describe("npm run data:setup", () => {
  const database = `hr_setup_${process.pid}`;

  it("prepares a database, applies the migrations, and writes the suite's settings", () => {
    const { output, file, settings } = setUp(database);

    expect(output).toMatch(new RegExp(`Set up ${database}: .*migrations [0-9, ]+ applied`));
    // The provisioner's URL is for the suite's fixtures; global-setup never gives it to the app.
    expect(Object.keys(settings).sort()).toEqual([
      "appUrl",
      "database",
      "peopleAdminUrl",
      "provisionerUrl",
    ]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // No connection string, and so no password, reaches the output.
    expect(output).not.toContain("mongodb://");
  });

  it("is idempotent: a second run has nothing left to migrate", () => {
    expect(setUp(database).output).toContain("no pending migrations");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
