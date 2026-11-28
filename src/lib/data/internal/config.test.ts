import { describe, expect, it } from "vitest";

import { isValidDatabaseName, readDataConfig } from "./config";

const valid = {
  MONGODB_URL: "mongodb://hr-app:secret@127.0.0.1:27018/?directConnection=true&authSource=hr",
  MONGODB_DATABASE: "hr_operations",
};

describe("readDataConfig", () => {
  it("reads the application connection settings", () => {
    expect(readDataConfig(valid)).toEqual({ url: valid.MONGODB_URL, database: "hr_operations" });
  });

  it("accepts an SRV connection string", () => {
    const url = "mongodb+srv://hr-app:secret@cluster.example.com/";
    expect(readDataConfig({ ...valid, MONGODB_URL: url }).url).toBe(url);
  });

  it.each([
    ["a missing URL", { MONGODB_DATABASE: "hr" }],
    ["a missing database", { MONGODB_URL: valid.MONGODB_URL }],
    ["a blank URL", { ...valid, MONGODB_URL: "  " }],
    ["a URL with another scheme", { ...valid, MONGODB_URL: "https://example.com" }],
    ["a database name with a dot", { ...valid, MONGODB_DATABASE: "hr.ops" }],
  ])("rejects %s", (_case, env) => {
    expect(() => readDataConfig(env)).toThrow();
  });
});

describe("isValidDatabaseName", () => {
  it("allows up to 64 letters, digits, hyphens and underscores", () => {
    expect(isValidDatabaseName("a".repeat(64))).toBe(true);
    expect(isValidDatabaseName("a".repeat(65))).toBe(false);
    expect(isValidDatabaseName("hr ops")).toBe(false);
    expect(isValidDatabaseName("")).toBe(false);
  });
});
