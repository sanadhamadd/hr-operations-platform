import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import {
  assertMembershipRole,
  assertRole,
  assertSyntheticEmail,
  createAdminClient,
  parseArguments,
  ProvisioningError,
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
 * PostgreSQL membership upserts. `failing` makes every step of one store throw; `mongoError`
 * replaces MongoDB's failure; `factors` is the target's MFA factors, which deletes remove.
 */
function fakeStores(
  membership: { role: string; status: string } | null = { role: "hr", status: "active" },
) {
  const log: string[] = [];
  const failing = new Set<string>();
  const state = {
    factors: ["f1", "f2"],
    mongoError: undefined as Error | undefined,
    onList: undefined as (() => void) | undefined,
  };
  const step = (name: string) => {
    log.push(name);
    const store = name.split(" ")[0];
    if (store === "mongo" && failing.has("mongo") && state.mongoError) throw state.mongoError;
    if (failing.has(store) || failing.has(name)) throw new Error(`${name} failed`);
  };
  const result = (name: string, data: object = {}) => {
    try {
      step(name);
      return { data: { user: { id: userId }, ...data }, error: null };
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
          listFactors: async () => {
            const listed = result("supabase list-factors", {
              factors: state.factors.map((id) => ({ id })),
            });
            state.onList?.();
            return listed;
          },
          deleteFactor: async ({ id }: { id: string }) => {
            const deleted = result(`supabase delete ${id}`);
            if (!deleted.error) state.factors = state.factors.filter((factor) => factor !== id);
            return deleted;
          },
        },
      },
    },
  } as unknown as SupabaseClient;
  const provisioner = {
    findMembership: async () => membership,
    findPerson: async () => ({ personId: "64b7f0c2a1b2c3d4e5f60718", authUserId: userId }),
    setMembership: async (_id: string, change: object) => {
      step(`mongo ${JSON.stringify(change)}`);
      return { version: 2, created: false, changed: true };
    },
    authenticatorReset: async (
      _t: string,
      _o: string,
      record: { stage: string; factorIds?: string[]; factorsRemoved?: number },
    ) =>
      step(
        record.stage === "requested"
          ? `mongo reset-requested ${record.factorIds!.join(",")}`
          : `mongo reset-completed ${record.factorsRemoved}`,
      ),
    movePermissions: async () => ({ moved: 1, dropped: [operatorId] }),
  } as unknown as Stores["provisioner"];
  return { stores: { admin, provisioner } satisfies Stores, log, failing, state };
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

  it("puts PostgreSQL back when MongoDB refuses a narrowing by a named rule", async () => {
    const { stores, log, failing, state } = fakeStores();
    failing.add("mongo");
    state.mongoError = new ProvisioningError("reports_need_manager", "Reports need a manager.");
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

describe("reset-authenticator (Engineer A's note 2, Hunter T6a4 M2)", () => {
  const reset = ["reset-authenticator", "target@example.com", "--operator", "operator@example.com"];

  it("records the request, ends the sessions, removes every factor, then records the outcome", async () => {
    const { stores, log } = fakeStores();
    await runCommand(stores, reset);
    expect(log).toEqual([
      "supabase list-factors",
      "mongo reset-requested f1,f2",
      "postgres end-sessions",
      "supabase delete f1",
      "supabase delete f2",
      "supabase list-factors",
      "mongo reset-completed 2",
    ]);
  });

  it("removes a factor enrolled during the reset, by listing again", async () => {
    const { stores, log, state } = fakeStores();
    let lists = 0;
    state.onList = () => {
      lists += 1;
      if (lists === 1) state.factors.push("f3");
    };
    await expect(runCommand(stores, reset)).resolves.toMatch(/Removed 3/);
    expect(log.slice(-3)).toEqual([
      "supabase delete f3",
      "supabase list-factors",
      "mongo reset-completed 3",
    ]);
  });

  it("leaves the request on record when a removal fails part way", async () => {
    const { stores, log, failing } = fakeStores();
    failing.add("supabase delete f2");
    await expect(runCommand(stores, reset)).rejects.toThrow(/run the reset again/);
    expect(log).toContain("mongo reset-requested f1,f2");
    expect(log).not.toContain("mongo reset-completed 1");
  });

  it("removes nothing when the re-check refuses", async () => {
    const { stores, log, failing } = fakeStores();
    failing.add("mongo");
    await expect(runCommand(stores, reset)).rejects.toThrow();
    expect(log).toEqual(["supabase list-factors", "mongo reset-requested f1,f2"]);
  });

  it("needs --operator", async () => {
    const { stores } = fakeStores();
    await expect(runCommand(stores, ["reset-authenticator", "target@example.com"])).rejects.toThrow(
      "--operator is required.",
    );
  });
});

describe("cut-offs and reverts (Hunter T6a4 M1, L1, L3)", () => {
  it("disables an account MongoDB has no membership for: PostgreSQL and the ban", async () => {
    const { stores, log } = fakeStores(null);
    await expect(runCommand(stores, ["disable", "target@example.com"])).resolves.toMatch(
      /only PostgreSQL was changed/,
    );
    expect(log).toEqual(["postgres employee disabled", "supabase ban"]);
  });

  it("demotes such an account in PostgreSQL, but refuses to promote or enable it", async () => {
    const demotion = fakeStores(null);
    await runCommand(demotion.stores, ["role", "target@example.com", "employee"]);
    expect(demotion.log).toEqual(["postgres employee active"]);
    const promotion = fakeStores(null);
    await expect(
      runCommand(promotion.stores, ["role", "target@example.com", "hr"]),
    ).rejects.toThrow(/create or invite/);
    await expect(runCommand(promotion.stores, ["enable", "target@example.com"])).rejects.toThrow(
      /create or invite/,
    );
    expect(promotion.log).toEqual([]);
  });

  it("keeps PostgreSQL narrowed when MongoDB's outcome is unknown", async () => {
    const { stores, log, failing, state } = fakeStores();
    failing.add("mongo");
    state.mongoError = new ProvisioningError("busy", "busy");
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow(
      /stays narrowed; run the command again/,
    );
    expect(log).toEqual(["postgres hr_admin disabled", 'mongo {"status":"disabled"}']);
  });

  it("keeps the refusal when undoing the narrowing fails too", async () => {
    const { stores, failing, state } = fakeStores();
    failing.add("mongo");
    failing.add("postgres hr_admin active");
    state.mongoError = new ProvisioningError("revoke_first", "Revoke people.manage first.");
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow(
      /Revoke people\.manage first\. PostgreSQL also stays narrowed/,
    );
  });

  it("refuses create for a disabled account, pointing to enable", async () => {
    const { stores, log } = fakeStores({ role: "hr", status: "disabled" });
    await expect(runCommand(stores, ["create", "target@example.com", "hr"])).rejects.toThrow(
      /use enable/,
    );
    expect(log).toEqual([]);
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
