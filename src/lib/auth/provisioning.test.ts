import type { SupabaseClient } from "@supabase/supabase-js";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  assertMembershipRole,
  assertSyntheticEmail,
  commandEnvironment,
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

  it("accepts only the three membership roles", () => {
    expect(assertMembershipRole("manager")).toBe("manager");
    expect(() => assertMembershipRole("hr_admin")).toThrow();
    expect(() => assertMembershipRole("admin")).toThrow();
    expect(() => assertMembershipRole("")).toThrow();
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
    /** Whether PostgreSQL has a membership, for set_membership_status. */
    inPostgres: true,
    /** Whether set_membership_role finds a role to change. */
    roleChanges: true,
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
    rpc: async (name: string, args: { new_role: string; new_status: string }) => {
      if (name === "set_membership_role") {
        const changed = result(`postgres role ${args.new_role}`);
        return changed.error ? changed : { data: state.roleChanges ? 1 : 0, error: null };
      }
      if (name === "set_membership_status") {
        const changed = result(`postgres status ${args.new_status}`);
        return changed.error ? changed : { data: state.inPostgres ? 1 : 0, error: null };
      }
      return result(
        name === "end_user_sessions"
          ? "postgres end-sessions"
          : `postgres ${args.new_role} ${args.new_status}`,
      );
    },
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

describe("the store order now MongoDB decides access (Engineer A's T6b2a note 1)", () => {
  it("disables in MongoDB, then PostgreSQL, then bans", async () => {
    const { stores, log } = fakeStores();
    await runCommand(stores, ["disable", "target@example.com"]);
    expect(log).toEqual([
      'mongo {"status":"disabled"}',
      "postgres hr_admin disabled",
      "supabase ban",
      "postgres end-sessions",
    ]);
  });

  it("enables by lifting the ban, then PostgreSQL, then MongoDB last", async () => {
    const { stores, log } = fakeStores({ role: "hr", status: "disabled" });
    await runCommand(stores, ["enable", "target@example.com"]);
    expect(log).toEqual([
      "supabase unban",
      "postgres hr_admin active",
      'mongo {"status":"active"}',
    ]);
  });

  it("demotes from hr in MongoDB first, and promotes to hr in MongoDB last", async () => {
    const demotion = fakeStores();
    await runCommand(demotion.stores, ["role", "target@example.com", "manager"]);
    expect(demotion.log).toEqual(['mongo {"role":"manager"}', "postgres employee active"]);
    const promotion = fakeStores({ role: "employee", status: "active" });
    await runCommand(promotion.stores, ["role", "target@example.com", "hr"]);
    expect(promotion.log).toEqual(["postgres hr_admin active", 'mongo {"role":"hr"}']);
  });

  it("writes nothing more, and does not ban, when MongoDB refuses a narrowing by a named rule", async () => {
    const { stores, log, failing, state } = fakeStores();
    failing.add("mongo");
    state.mongoError = new ProvisioningError("reports_need_manager", "Reports need a manager.");
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow(
      "Reports need a manager.",
    );
    expect(log).toEqual(['mongo {"status":"disabled"}']);
  });

  it("still narrows PostgreSQL and bans, but never reports success, when MongoDB's outcome is unknown", async () => {
    const { stores, log, failing, state } = fakeStores();
    failing.add("mongo");
    state.mongoError = new ProvisioningError("busy", "busy");
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow(
      /did not confirm the change; PostgreSQL is narrowed\. Run the command again\. The account is banned/,
    );
    expect(log).toEqual([
      'mongo {"status":"disabled"}',
      "postgres hr_admin disabled",
      "supabase ban",
      "postgres end-sessions",
    ]);
  });

  it("says when PostgreSQL could not be narrowed either, after an unknown MongoDB outcome (Hunter T6b2c L3)", async () => {
    const { stores, failing, state } = fakeStores();
    failing.add("mongo");
    failing.add("postgres hr_admin disabled");
    state.mongoError = new ProvisioningError("busy", "busy");
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow(
      /PostgreSQL could not be narrowed either\. Run the command again/,
    );
  });

  it("ends the account's sessions on disable, so it is refused at once (A's T6b2b note 2)", async () => {
    const { stores, log } = fakeStores();
    await runCommand(stores, ["disable", "target@example.com"]);
    expect(log.slice(-2)).toEqual(["supabase ban", "postgres end-sessions"]);
  });

  it("reports, never undoes, a PostgreSQL failure after MongoDB narrowed, and still bans", async () => {
    const { stores, log, failing } = fakeStores();
    failing.add("postgres hr_admin disabled");
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow(
      /PostgreSQL could not follow/,
    );
    expect(log).toEqual([
      'mongo {"status":"disabled"}',
      "postgres hr_admin disabled",
      "supabase ban",
      "postgres end-sessions",
    ]);
  });

  it("puts PostgreSQL back when MongoDB refuses a widening by a named rule", async () => {
    const { stores, log, failing, state } = fakeStores({ role: "employee", status: "active" });
    failing.add("mongo");
    state.mongoError = new ProvisioningError("invalid_input", "Not a current person.");
    await expect(runCommand(stores, ["role", "target@example.com", "hr"])).rejects.toThrow(
      "Not a current person.",
    );
    expect(log).toEqual([
      "postgres hr_admin active",
      'mongo {"role":"hr"}',
      "postgres employee active",
    ]);
  });

  it("leaves PostgreSQL ahead, with a rerun instruction, when a widening's outcome is unknown", async () => {
    const { stores, log, failing, state } = fakeStores({ role: "hr", status: "disabled" });
    failing.add("mongo");
    state.mongoError = new ProvisioningError("busy", "busy");
    await expect(runCommand(stores, ["enable", "target@example.com"])).rejects.toThrow(
      /PostgreSQL is ahead of it\. Run the command again/,
    );
    // MongoDB, which decides access, still says disabled, so the session refuses the account.
    expect(log).toEqual([
      "supabase unban",
      "postgres hr_admin active",
      'mongo {"status":"active"}',
    ]);
  });

  // A create or invite is a widening too (B's review of T6b2c).
  const created =
    'mongo {"personId":"64b7f0c2a1b2c3d4e5f60718","role":"employee","status":"active"}';

  it("creates the membership in PostgreSQL first and MongoDB last", async () => {
    const { stores, log } = fakeStores(null);
    await runCommand(stores, ["create", "target@example.com", "employee"]);
    expect(log).toEqual(["postgres employee active", created]);
  });

  it("disables PostgreSQL's copy when MongoDB refuses a create by a named rule", async () => {
    const { stores, log, failing, state } = fakeStores(null);
    failing.add("mongo");
    state.mongoError = new ProvisioningError("conflict", "This person already has a membership.");
    await expect(runCommand(stores, ["create", "target@example.com", "employee"])).rejects.toThrow(
      "This person already has a membership.",
    );
    expect(log).toEqual(["postgres employee active", created, "postgres status disabled"]);
  });

  it("leaves PostgreSQL ahead, with a rerun instruction, when a create's outcome is unknown", async () => {
    const { stores, log, failing, state } = fakeStores(null);
    failing.add("mongo");
    state.mongoError = new ProvisioningError("busy", "busy");
    await expect(runCommand(stores, ["create", "target@example.com", "employee"])).rejects.toThrow(
      /PostgreSQL is ahead of it\. Run the command again/,
    );
    expect(log).toEqual(["postgres employee active", created]);
  });

  it("leaves the account narrowed when the ban fails after a disable", async () => {
    const { stores, log, failing } = fakeStores();
    failing.add("supabase");
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow(
      /run disable again/,
    );
    expect(log.slice(0, 2)).toEqual(['mongo {"status":"disabled"}', "postgres hr_admin disabled"]);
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
  it("disables and re-enables an account MongoDB has no membership for, keeping its PostgreSQL role (Review C)", async () => {
    const { stores, log } = fakeStores(null);
    await expect(runCommand(stores, ["disable", "target@example.com"])).resolves.toMatch(
      /refused whatever PostgreSQL says; only PostgreSQL was changed/,
    );
    // Enabling it in PostgreSQL gives no access: the operator is told so (Hunter T6b2c 7).
    await expect(runCommand(stores, ["enable", "target@example.com"])).resolves.toMatch(
      /refused whatever PostgreSQL says.*Run create with --person/,
    );
    // Status only: provision_membership, which would set a role, is never called.
    expect(log).toEqual([
      "postgres status disabled",
      "supabase ban",
      "postgres end-sessions",
      "supabase unban",
      "postgres status active",
    ]);
  });

  it("says on enable that a role dropped by an earlier disable must be set again (Review A)", async () => {
    const { stores } = fakeStores(null);
    await expect(runCommand(stores, ["enable", "target@example.com"])).resolves.toMatch(
      /the role was not kept; set it with role/,
    );
  });

  it("bans, then fails, when disabling an account with no membership in either store", async () => {
    const { stores, log, state } = fakeStores(null);
    state.inPostgres = false;
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow(
      /it is banned, nothing more/,
    );
    expect(log).toEqual(["postgres status disabled", "supabase ban", "postgres end-sessions"]);
  });

  it("refuses to enable an account with no membership in either store", async () => {
    const { stores, state } = fakeStores(null);
    state.inPostgres = false;
    await expect(runCommand(stores, ["enable", "target@example.com"])).rejects.toThrow(
      /run create first/,
    );
  });

  it("demotes such an account in PostgreSQL, but refuses to promote it", async () => {
    const demotion = fakeStores(null);
    await expect(
      runCommand(demotion.stores, ["role", "target@example.com", "employee"]),
    ).resolves.toMatch(/its status unchanged/);
    expect(demotion.log).toEqual(["postgres role employee"]);
    const promotion = fakeStores(null);
    await expect(
      runCommand(promotion.stores, ["role", "target@example.com", "hr"]),
    ).rejects.toThrow(/create or invite/);
    expect(promotion.log).toEqual([]);
  });

  it("keeps a disabled PostgreSQL-only account disabled through a role change (Hunter T6a5 M1)", async () => {
    const { stores, log } = fakeStores(null);
    await runCommand(stores, ["disable", "target@example.com"]);
    await runCommand(stores, ["role", "target@example.com", "employee"]);
    expect(log).toEqual([
      "postgres status disabled",
      "supabase ban",
      "postgres end-sessions",
      "postgres role employee",
    ]);
    expect(log.some((line) => line.includes("active"))).toBe(false);
  });

  it("refuses a PostgreSQL-only role change that would change nothing there", async () => {
    const { stores, state } = fakeStores(null);
    state.roleChanges = false;
    await expect(runCommand(stores, ["role", "target@example.com", "manager"])).rejects.toThrow(
      /Nothing to change/,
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

describe("what a command loads (Hunter T6a4 L4)", () => {
  it("reads exactly four settings, and none of the other passwords in the files", () => {
    const directory = mkdtempSync(join(tmpdir(), "hr-provision-env-"));
    writeFileSync(
      join(directory, ".env.local"),
      "SUPABASE_URL=http://127.0.0.1:54321\nSUPABASE_SECRET_KEY=sb_secret_x\n" +
        "SUPABASE_PUBLISHABLE_KEY=sb_publishable_x\n" +
        "MONGODB_URL=mongodb://hr-app:app@127.0.0.1/\n" +
        "MONGODB_PEOPLE_ADMIN_URL=mongodb://hr-people-admin:pa@127.0.0.1/\n" +
        "MONGODB_DATABASE=hr_operations\n",
    );
    writeFileSync(
      join(directory, ".env.data"),
      "MONGODB_PEOPLE_ADMIN_PASSWORD=people\nMONGODB_PROVISIONER_PASSWORD=p\n" +
        "MONGODB_PROVISIONER_URL=mongodb://hr-provisioner:p@127.0.0.1/\n",
    );
    const before = { ...process.env };
    const settings = commandEnvironment(directory, {});
    // Nothing read from the files reaches the process environment.
    expect(process.env).toEqual(before);
    expect(settings).toEqual({
      SUPABASE_URL: "http://127.0.0.1:54321",
      SUPABASE_SECRET_KEY: "sb_secret_x",
      MONGODB_DATABASE: "hr_operations",
      MONGODB_PROVISIONER_URL: "mongodb://hr-provisioner:p@127.0.0.1/",
    });
    // A value already in the environment wins over the file.
    expect(commandEnvironment(directory, { MONGODB_DATABASE: "other" }).MONGODB_DATABASE).toBe(
      "other",
    );
  });

  it("strips matching quotes and refuses a key given twice (Hunter T6a5 L2)", () => {
    const directory = mkdtempSync(join(tmpdir(), "hr-provision-env-"));
    writeFileSync(
      join(directory, ".env.local"),
      "SUPABASE_URL=\"http://127.0.0.1:54321\"\nexport MONGODB_DATABASE='hr_operations'\n",
    );
    writeFileSync(
      join(directory, ".env.data"),
      "MONGODB_PROVISIONER_URL=a\nMONGODB_PROVISIONER_URL=b\n",
    );
    expect(() => commandEnvironment(directory, {})).toThrow(
      "MONGODB_PROVISIONER_URL appears more than once in .env.data.",
    );
    writeFileSync(join(directory, ".env.data"), "MONGODB_PROVISIONER_URL=a\n");
    expect(commandEnvironment(directory, {})).toMatchObject({
      SUPABASE_URL: "http://127.0.0.1:54321",
      MONGODB_DATABASE: "hr_operations",
    });
  });

  it("refuses unknown options, so a typo is never dropped (Hunter T6a5 L3)", async () => {
    const { stores, log } = fakeStores();
    await expect(
      runCommand(stores, ["disable", "target@example.com", "--reasign-to", "LW-0003"]),
    ).rejects.toThrow("Unknown option for disable: --reasign-to.");
    await expect(runCommand(stores, ["grant", "target@example.com", "--root"])).rejects.toThrow(
      /Unknown option/,
    );
    expect(log).toEqual([]);
  });

  it("is not loaded from env files by the npm script, whose flags are pinned", () => {
    const script = JSON.parse(readFileSync("package.json", "utf8")).scripts["auth:provision"];
    expect(script).not.toMatch(/--env-file/);
    expect(script.split(" ")).toEqual(
      expect.arrayContaining([
        "--experimental-transform-types",
        "--import",
        "./src/lib/data/internal/provisioner/register.ts",
        "src/lib/auth/provisioning.ts",
      ]),
    );
  });

  it("leaves PostgreSQL memberships to provisioning.ts alone among application files", () => {
    const files = (directory: string): string[] =>
      readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? files(join(directory, entry.name))
          : /\.(ts|tsx|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)
            ? [join(directory, entry.name)]
            : [],
      );
    // Application code only: tests call these functions on purpose (fixtures that seed both
    // stores, and the checks that the REST API refuses them), so test files are out of scope.
    const writers = files("src").filter((file) =>
      /provision_membership|set_membership_status|set_membership_role/.test(
        readFileSync(file, "utf8"),
      ),
    );
    expect(writers).toEqual([join("src", "lib", "auth", "provisioning.ts")]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
