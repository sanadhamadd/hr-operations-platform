import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import {
  assertMembershipRole,
  assertRole,
  assertSyntheticEmail,
  createAdminClient,
  parseArguments,
  runCommand,
  type Stores,
} from "./provisioning";

describe("provisioning input checks", () => {
  it("accepts and normalizes synthetic example.com addresses", () => {
    expect(assertSyntheticEmail(" Jordan.Lee@Example.com ")).toBe("jordan.lee@example.com");
  });

  it.each([
    "person@larkspur.test",
    "person@example.com.evil",
    "person@sub.example.com",
    "not-an-email",
    "",
  ])("rejects %j", (email) => {
    expect(() => assertSyntheticEmail(email)).toThrow("example.com");
  });

  it("accepts only the two PostgreSQL roles, and the three MongoDB roles", () => {
    expect(assertMembershipRole("manager")).toBe("manager");
    expect(() => assertMembershipRole("hr_admin")).toThrow();
    expect(assertRole("employee")).toBe("employee");
    expect(assertRole("hr")).toBe("hr");
    expect(() => assertRole("admin")).toThrow();
    expect(() => assertRole("")).toThrow();
  });

  it("requires the secret key to create an admin client", () => {
    expect(() => createAdminClient({ SUPABASE_URL: "http://127.0.0.1:54321" })).toThrow(
      "SUPABASE_SECRET_KEY",
    );
  });
});

const userId = "00000000-0000-4000-8000-000000000001";
const operatorId = "00000000-0000-4000-8000-000000000002";

/**
 * Fake stores that record every write in order: Supabase calls, MongoDB membership changes and
 * PostgreSQL membership upserts. `failing` makes one step throw.
 */
function fakeStores(membership = { role: "hr", status: "active" }) {
  const log: string[] = [];
  const failing = new Set<string>();
  const step = (name: string) => {
    log.push(name);
    if (failing.has(name.split(" ")[0])) throw new Error(`${name} failed`);
  };
  const result = (name: string) => {
    try {
      step(name);
      return { data: { factors: [{ id: "f1" }, { id: "f2" }], user: { id: userId } }, error: null };
    } catch (error) {
      return { data: null, error };
    }
  };
  const admin = {
    rpc: async (name: string, args: { new_role: string; new_status: string }) =>
      result(
        name === "end_user_sessions"
          ? "postgres end-sessions"
          : `postgres ${args.new_role} ${args.new_status}`,
      ),
    auth: {
      admin: {
        listUsers: async () => ({
          data: {
            users: [
              { id: userId, email: "target@example.com" },
              { id: operatorId, email: "operator@example.com" },
            ],
          },
          error: null,
        }),
        updateUserById: async (_id: string, { ban_duration }: { ban_duration: string }) =>
          result(ban_duration === "none" ? "supabase unban" : "supabase ban"),
        mfa: {
          listFactors: async () => result("supabase list-factors"),
          deleteFactor: async ({ id }: { id: string }) => result(`supabase delete ${id}`),
        },
      },
    },
  } as unknown as SupabaseClient;
  const provisioner = {
    findMembership: async () => membership,
    findPerson: async () => ({ personId: "64b7f0c2a1b2c3d4e5f60718" }),
    setMembership: async (_id: string, change: object) => {
      step(`mongo ${JSON.stringify(change)}`);
      return { version: 2, created: false, changed: true };
    },
    authenticatorReset: async (_t: string, _o: string, removed?: number) =>
      step(removed === undefined ? "mongo check-reset" : `mongo record-reset ${removed}`),
    movePermissions: async () => ({ moved: 1, dropped: [operatorId] }),
  } as unknown as Stores["provisioner"];
  return { stores: { admin, provisioner } satisfies Stores, log, failing };
}

describe("the store order (Engineer A's note 1): the read store narrowed first, widened last", () => {
  it("disables in PostgreSQL, then MongoDB, then bans", async () => {
    const { stores, log } = fakeStores();
    await runCommand(stores, ["disable", "target@example.com"]);
    expect(log).toEqual([
      "postgres hr_admin disabled",
      'mongo {"status":"disabled"}',
      "supabase ban",
    ]);
  });

  it("enables by lifting the ban, then MongoDB, then PostgreSQL", async () => {
    const { stores, log } = fakeStores({ role: "hr", status: "disabled" });
    await runCommand(stores, ["enable", "target@example.com"]);
    expect(log).toEqual([
      "supabase unban",
      'mongo {"status":"active"}',
      "postgres hr_admin active",
    ]);
  });

  it("demotes from hr in PostgreSQL first, and promotes to hr in PostgreSQL last", async () => {
    const demotion = fakeStores();
    await runCommand(demotion.stores, ["role", "target@example.com", "manager"]);
    expect(demotion.log).toEqual(["postgres employee active", 'mongo {"role":"manager"}']);
    const promotion = fakeStores({ role: "employee", status: "active" });
    await runCommand(promotion.stores, ["role", "target@example.com", "hr"]);
    expect(promotion.log).toEqual(['mongo {"role":"hr"}', "postgres hr_admin active"]);
  });

  it("puts PostgreSQL back when MongoDB refuses a narrowing", async () => {
    const { stores, log, failing } = fakeStores();
    failing.add("mongo");
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow();
    expect(log).toEqual([
      "postgres hr_admin disabled",
      'mongo {"status":"disabled"}',
      "postgres hr_admin active",
    ]);
  });

  it("leaves the read store unwidened when a widening fails part way", async () => {
    const { stores, log, failing } = fakeStores({ role: "hr", status: "disabled" });
    failing.add("mongo");
    await expect(runCommand(stores, ["enable", "target@example.com"])).rejects.toThrow();
    // The ban is lifted, but PostgreSQL still says disabled, so the session refuses the account.
    expect(log).toEqual(["supabase unban", 'mongo {"status":"active"}']);
  });

  it("leaves the account narrowed when the ban fails after a disable", async () => {
    const { stores, log, failing } = fakeStores();
    failing.add("supabase");
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow(
      /run disable again/,
    );
    expect(log.slice(0, 2)).toEqual(["postgres hr_admin disabled", 'mongo {"status":"disabled"}']);
  });
});

describe("reset-authenticator (Engineer A's note 2)", () => {
  it("checks both members, removes every factor, ends the sessions, then records the operator", async () => {
    const { stores, log } = fakeStores();
    const ended: string[] = [];
    await runCommand(
      { ...stores, endSessions: async (id: string) => void ended.push(id) } as Stores,
      ["reset-authenticator", "target@example.com", "--operator", "operator@example.com"],
    );
    expect(log).toEqual([
      "mongo check-reset",
      "supabase list-factors",
      "supabase delete f1",
      "supabase delete f2",
      "mongo record-reset 2",
    ]);
    expect(ended).toEqual([userId]);
  });

  it("ends the sessions through end_user_sessions with the secret key", async () => {
    const { stores, log } = fakeStores();
    await runCommand(stores, [
      "reset-authenticator",
      "target@example.com",
      "--operator",
      "operator@example.com",
    ]);
    expect(log).toContain("postgres end-sessions");
    expect(log.indexOf("postgres end-sessions")).toBeLessThan(log.indexOf("mongo record-reset 2"));
  });

  it("removes nothing when the check refuses", async () => {
    const { stores, log, failing } = fakeStores();
    failing.add("mongo");
    await expect(
      runCommand(stores, [
        "reset-authenticator",
        "target@example.com",
        "--operator",
        "operator@example.com",
      ]),
    ).rejects.toThrow();
    expect(log).toEqual(["mongo check-reset"]);
  });

  it("needs --operator", async () => {
    const { stores } = fakeStores();
    await expect(runCommand(stores, ["reset-authenticator", "target@example.com"])).rejects.toThrow(
      "--operator is required.",
    );
  });
});

describe("the command line's arguments", () => {
  it("reads positional arguments, --name value options and --root", () => {
    expect(
      parseArguments(["ensure-person", "E-1", "a@example.com", "--root", "--given", "Avery"]),
    ).toEqual({
      positional: ["ensure-person", "E-1", "a@example.com"],
      options: { root: true, given: "Avery" },
    });
    expect(() => parseArguments(["grant", "--operator"])).toThrow("--operator needs a value.");
  });

  it("prints the accounts move-permissions dropped (Hunter T6a3 L2)", async () => {
    const { stores } = fakeStores();
    await expect(runCommand(stores, ["move-permissions"])).resolves.toMatch(
      new RegExp(`dropped 1 \\(accounts ${operatorId}\\).*data:setup`),
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
