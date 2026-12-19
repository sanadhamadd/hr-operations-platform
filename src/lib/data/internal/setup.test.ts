import { beforeEach, describe, expect, it, vi } from "vitest";

const connection = vi.hoisted(() => ({ createMongoClient: vi.fn(), createUserClient: vi.fn() }));
vi.mock("./connection", () => connection);

const { sweepRefusal, sweepTestDatabases, sweepUrlRefusal } = await import("./setup");

const local = "mongodb://root:secret@127.0.0.1:27018/?directConnection=true&authSource=admin";
const now = new Date("2026-12-18T12:00:00Z");
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);

/** A container holding `databases`, each with its first migration time (null: no record). */
function container(databases: Record<string, Date | null | "unreadable">) {
  const dropped: string[] = [];
  const commands: [string, object][] = [];
  const client = {
    db: (name: string) => ({
      admin: () => ({
        listDatabases: async () => ({
          databases: Object.keys(databases).map((n) => ({ name: n })),
        }),
      }),
      collection: () => ({
        find: () => ({
          sort: () => ({
            limit: () => ({
              toArray: async () => {
                const first = databases[name];
                if (first === "unreadable") throw new Error("not authorised");
                return first ? [{ appliedAt: first }] : [];
              },
            }),
          }),
        }),
      }),
      dropDatabase: async () => void dropped.push(name),
      command: async (command: object) => void commands.push([name, command]),
    }),
    close: vi.fn(async () => {}),
  };
  connection.createMongoClient.mockReturnValue(client);
  return { dropped, commands, client };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("the sweep's connection check", () => {
  it.each([
    ["a remote host", "mongodb://root:x@db.example.com:27017/?directConnection=true"],
    ["a private address", "mongodb://root:x@10.0.0.5:27017/?directConnection=true"],
    ["several hosts", "mongodb://root:x@127.0.0.1:27017,127.0.0.1:27018/?directConnection=true"],
    ["an SRV record", "mongodb+srv://root:x@localhost/?directConnection=true"],
    ["a replica set", `${local}&replicaSet=rs0`],
    ["a replica set in another case", `${local}&REPLICASET=rs0`],
    ["no directConnection", "mongodb://root:x@127.0.0.1:27018/?authSource=admin"],
    ["directConnection=false", "mongodb://root:x@localhost:27018/?directConnection=false"],
    ["an unreadable URL", "not a url"],
  ])("refuses %s", (_case, url) => {
    expect(sweepUrlRefusal(url)).not.toBeNull();
  });

  it.each([
    local,
    "mongodb://root:x@localhost:27038/?directConnection=true",
    "mongodb://root:x@[::1]:27018/?directconnection=true",
  ])("allows the local container %s", (url) => {
    expect(sweepUrlRefusal(url)).toBeNull();
  });
});

describe("which databases the sweep may drop", () => {
  it.each([
    "hr",
    "admin",
    "local",
    "hr_setup_12",
    "hr_integration_1234abc",
    "hr_integration_1234abcd_x",
    "test_",
    "test_questions",
    "test_questions_1234abcg",
    "Test_questions_1234abcd",
    "xtest_questions_1234abcd",
  ])("refuses %s, which no suite creates", (name) => {
    expect(sweepRefusal(name, hoursAgo(48), now)).toBe("not_a_test_database");
  });

  it.each([null, new Date(Number.NaN)])("refuses a database whose age is unknown (%s)", (when) => {
    expect(sweepRefusal("test_questions_1234abcd", when, now)).toBe("unknown_age");
  });

  it("keeps a database a day old or younger, and allows an older one", () => {
    expect(sweepRefusal("test_questions_1234abcd", hoursAgo(24), now)).toBe("too_recent");
    expect(sweepRefusal("test_questions_1234abcd", hoursAgo(1), now)).toBe("too_recent");
    expect(sweepRefusal("test_questions_1234abcd", hoursAgo(25), now)).toBeNull();
    expect(sweepRefusal("hr_integration_0a1b2c3d", hoursAgo(72), now)).toBeNull();
  });
});

describe("sweeping the container", () => {
  const stores = {
    hr: hoursAgo(500),
    admin: null,
    test_questions_1234abcd: hoursAgo(48),
    hr_integration_0a1b2c3d: hoursAgo(30),
    test_analytics_explain_feedbeef: hoursAgo(2),
    test_people_00000000: null,
    test_faqs_11111111: "unreadable" as const,
  };

  it("refuses a remote host before connecting", async () => {
    await expect(
      sweepTestDatabases("mongodb://root:x@db.example.com/?directConnection=true", { now }),
    ).rejects.toThrow(/not on this machine/);
    expect(connection.createMongoClient).not.toHaveBeenCalled();
  });

  it("lists by default and drops nothing", async () => {
    const { dropped, commands, client } = container(stores);
    expect(await sweepTestDatabases(local, { now })).toEqual([
      { name: "hr_integration_0a1b2c3d", createdAt: hoursAgo(30), outcome: "would_drop" },
      { name: "test_analytics_explain_feedbeef", createdAt: hoursAgo(2), outcome: "too_recent" },
      { name: "test_faqs_11111111", createdAt: null, outcome: "unknown_age" },
      { name: "test_people_00000000", createdAt: null, outcome: "unknown_age" },
      { name: "test_questions_1234abcd", createdAt: hoursAgo(48), outcome: "would_drop" },
    ]);
    expect(dropped).toEqual([]);
    expect(commands).toEqual([]);
    expect(client.close).toHaveBeenCalled();
  });

  it("with drop, removes only old test databases, with their users and roles", async () => {
    const { dropped, commands } = container(stores);
    const swept = await sweepTestDatabases(local, { drop: true, now });
    expect(swept.filter((entry) => entry.outcome === "dropped").map((entry) => entry.name)).toEqual(
      ["hr_integration_0a1b2c3d", "test_questions_1234abcd"],
    );
    expect(dropped).toEqual(["hr_integration_0a1b2c3d", "test_questions_1234abcd"]);
    expect(commands).toEqual([
      ["hr_integration_0a1b2c3d", { dropAllUsersFromDatabase: 1 }],
      ["hr_integration_0a1b2c3d", { dropAllRolesFromDatabase: 1 }],
      ["test_questions_1234abcd", { dropAllUsersFromDatabase: 1 }],
      ["test_questions_1234abcd", { dropAllRolesFromDatabase: 1 }],
    ]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
