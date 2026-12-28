import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { getDatabase, urlUser } = await import("./client");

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

  it("refuses to start with any command-line connection string", () => {
    for (const name of ["MONGODB_INDEXER_URL", "MONGODB_FORMS_URL", "MONGODB_RETENTION_URL"]) {
      const env = {
        ...settings(27106, "cache_f"),
        [name]: "mongodb://user:secret@127.0.0.1:27106/",
      };
      expect(() => getDatabase(env)).toThrow(new RegExp(`${name} must not be`));
      expect(() => getDatabase(env)).not.toThrow(/secret/);
      expect(() => getDatabase({ ...env, [name]: "" })).not.toThrow();
    }
  });

  it("refuses a command-line user's connection string pasted into MONGODB_URL", () => {
    const base = settings(27107, "cache_g");
    for (const user of ["hr-provisioner", "hr-indexer", "hr-forms", "hr-retention", "hr%2Dforms"]) {
      const url = `mongodb://${user}:secret@127.0.0.1:27107,127.0.0.1:27108/?authSource=cache_g`;
      const env = { ...base, MONGODB_URL: url };
      expect(() => getDatabase(env)).toThrow(/MONGODB_URL connects as a command-line user/);
      expect(() => getDatabase(env)).not.toThrow(/secret/);
    }
    // The application user, and a password that happens to look like a user, still connect.
    expect(() => getDatabase(base)).not.toThrow();
    const lookalike = "mongodb://hr-app:hr-forms@127.0.0.1:27107/?authSource=cache_g";
    expect(() => getDatabase({ ...base, MONGODB_URL: lookalike })).not.toThrow();
  });

  it("reads the user from a connection string, whatever its hosts", () => {
    expect(urlUser("mongodb://hr-app:p%40ss@h1:1,h2:2/db?x=1")).toBe("hr-app");
    expect(urlUser("mongodb+srv://hr%2Dforms:pw@cluster.example/")).toBe("hr-forms");
    expect(urlUser("mongodb://127.0.0.1:27018/")).toBeNull();
    expect(urlUser(undefined)).toBeNull();
  });

  it("gives up on an unreachable server after about two seconds", () => {
    expect(getDatabase(settings(27104, "cache_d")).client.options.serverSelectionTimeoutMS).toBe(
      2_000,
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
