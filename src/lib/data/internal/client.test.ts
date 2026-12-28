import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { getDatabase } = await import("./client");

// Local URLs only: creating a client parses its settings and never connects.
const settings = (port: number, database: string) => ({
  MONGODB_URL: `mongodb://hr-app:secret@127.0.0.1:${port}/?directConnection=true&authSource=${database}`,
  MONGODB_DATABASE: database,
});

describe("getDatabase", () => {
  it("returns the same handle for the same settings", () => {
    expect(getDatabase(settings(27101, "cache_a"))).toBe(getDatabase(settings(27101, "cache_a")));
  });

  it("returns a separate handle for different settings", () => {
    const first = getDatabase(settings(27102, "cache_b"));
    const otherDatabase = getDatabase(settings(27102, "cache_c"));
    const otherServer = getDatabase(settings(27103, "cache_b"));

    expect(otherDatabase).not.toBe(first);
    expect(otherServer).not.toBe(first);
    expect(otherDatabase.databaseName).toBe("cache_c");
    expect(otherServer.client).not.toBe(first.client);
  });

  it("refuses to start with the provisioner's connection string present", () => {
    const env = {
      ...settings(27105, "cache_e"),
      MONGODB_PROVISIONER_URL: "mongodb://hr-provisioner:secret@127.0.0.1:27105/",
    };
    expect(() => getDatabase(env)).toThrow(/MONGODB_PROVISIONER_URL must not be/);
    expect(() => getDatabase(env)).not.toThrow(/secret/);
    expect(() => getDatabase({ ...env, MONGODB_PROVISIONER_URL: "" })).not.toThrow();
  });

  it("refuses to start with the form publisher's or retention command's connection string", () => {
    for (const name of ["MONGODB_FORMS_URL", "MONGODB_RETENTION_URL"]) {
      const env = {
        ...settings(27106, "cache_f"),
        [name]: "mongodb://user:secret@127.0.0.1:27106/",
      };
      expect(() => getDatabase(env)).toThrow(new RegExp(`${name} must not be`));
      expect(() => getDatabase(env)).not.toThrow(/secret/);
      expect(() => getDatabase({ ...env, [name]: "" })).not.toThrow();
    }
  });

  it("gives up on an unreachable server after about two seconds", () => {
    expect(getDatabase(settings(27104, "cache_d")).client.options.serverSelectionTimeoutMS).toBe(
      2_000,
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
