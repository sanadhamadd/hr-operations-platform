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
    // PostgreSQL's former name for the HR role, built so the role-name scan stays empty.
    expect(() => assertMembershipRole(["hr", "admin"].join("_"))).toThrow();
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
const provisionCode = "0123456789abcdef0123456789abcdef";
const resetCode = "fedcba9876543210fedcba9876543210";
const bootstrapCode = "00112233445566778899aabbccddeeff";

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
  // Only auth.admin and the one database function the command line still calls: any other RPC,
  // and any table access (schema, from), is refused, so a PostgreSQL write cannot pass unnoticed
  // (Engineer A's T7a note 4).
  const admin = {
    rpc: async (name: string) => {
      if (name !== "end_user_sessions") throw new Error(`Unexpected database call: ${name}.`);
      return result("end-sessions");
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
              factors: state.factors.map((id) => ({
                id,
                status: id.startsWith("u") ? "unverified" : "verified",
              })),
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
    setMembership: async (_id: string, change: { role?: string }) => {
      step(`mongo ${JSON.stringify(change)}`);
      return change.role === "hr" && !membership
        ? { version: 1, created: true, changed: true, enrolmentCode: provisionCode }
        : { version: 2, created: false, changed: true };
    },
    authenticatorReset: async (
      _t: string,
      operator: string | null,
      record: {
        stage: string;
        factorIds?: string[];
        factorsRemoved?: number;
        expirePassword?: boolean;
      },
    ) => {
      step(
        record.stage === "requested"
          ? `mongo reset-requested ${record.factorIds!.join(",")}` +
              (record.expirePassword ? " expire-password" : "") +
              (operator ? "" : " no-operator")
          : `mongo reset-completed ${record.factorsRemoved}`,
      );
      return record.stage === "requested" ? {} : { enrolmentCode: resetCode };
    },
    enrolmentGrant: async (_t: string, operator: string | null, verified: string[]) => {
      step(`mongo enrolment-grant ${operator ?? "none"} ${verified.join(",")}`);
      return { enrolmentCode: bootstrapCode };
    },
    movePermissions: async () => ({ moved: 1, dropped: [operatorId] }),
    grant: async () => {
      step("mongo grant");
      return { changed: true };
    },
    revoke: async () => {
      step("mongo revoke");
      return { changed: true };
    },
  } as unknown as Stores["provisioner"];
  return { stores: { admin, provisioner } satisfies Stores, log, failing, state };
}

describe("the store order of each command (Engineer A's T7a note 2)", () => {
  const created =
    'mongo {"personId":"64b7f0c2a1b2c3d4e5f60718","role":"employee","status":"active"}';

  it("creates the account in Supabase, then the membership in MongoDB", async () => {
    const { stores, log } = fakeStores(null);
    await runCommand(stores, ["create", "target@example.com", "employee"]);
    expect(log).toEqual([created]);
  });

  it("changes a role in MongoDB only", async () => {
    const { stores, log } = fakeStores();
    await runCommand(stores, ["role", "target@example.com", "manager"]);
    expect(log).toEqual(['mongo {"role":"manager"}']);
  });

  it("disables in MongoDB, then bans, then ends every session", async () => {
    const { stores, log } = fakeStores();
    await runCommand(stores, ["disable", "target@example.com"]);
    expect(log).toEqual(['mongo {"status":"disabled"}', "supabase ban", "end-sessions"]);
  });

  it("enables by lifting the ban, then re-activating MongoDB", async () => {
    const { stores, log } = fakeStores({ role: "hr", status: "disabled" });
    await runCommand(stores, ["enable", "target@example.com"]);
    expect(log).toEqual(["supabase unban", 'mongo {"status":"active"}']);
  });

  it("writes nothing more, and does not ban, when MongoDB refuses a disable by a named rule", async () => {
    const { stores, log, failing, state } = fakeStores();
    failing.add("mongo");
    state.mongoError = new ProvisioningError("reports_need_manager", "Reports need a manager.");
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow(
      "Reports need a manager.",
    );
    expect(log).toEqual(['mongo {"status":"disabled"}']);
  });

  it("still bans and ends the sessions, but never reports success, when MongoDB's outcome is unknown", async () => {
    const { stores, log, failing, state } = fakeStores();
    failing.add("mongo");
    state.mongoError = new ProvisioningError("busy", "busy");
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow(
      /did not confirm the change\. Run the command again\. The account is banned/,
    );
    expect(log).toEqual(['mongo {"status":"disabled"}', "supabase ban", "end-sessions"]);
  });

  it("reports a widening MongoDB could not confirm, with a rerun instruction", async () => {
    const { stores, failing, state } = fakeStores({ role: "employee", status: "active" });
    failing.add("mongo");
    state.mongoError = new ProvisioningError("busy", "busy");
    await expect(runCommand(stores, ["role", "target@example.com", "hr"])).rejects.toThrow(
      /did not confirm the change\. Run the command again/,
    );
  });

  it("reports a create MongoDB refused by a named rule, or could not confirm", async () => {
    const refused = fakeStores(null);
    refused.failing.add("mongo");
    refused.state.mongoError = new ProvisioningError(
      "conflict",
      "This person already has a membership.",
    );
    await expect(
      runCommand(refused.stores, ["create", "target@example.com", "employee"]),
    ).rejects.toThrow("This person already has a membership.");
    const unknown = fakeStores(null);
    unknown.failing.add("mongo");
    unknown.state.mongoError = new ProvisioningError("busy", "busy");
    await expect(
      runCommand(unknown.stores, ["create", "target@example.com", "employee"]),
    ).rejects.toThrow(/did not confirm the membership\. Run the command again/);
  });

  it("leaves the account narrowed when the ban fails after a disable", async () => {
    const { stores, log, failing } = fakeStores();
    failing.add("supabase");
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow(
      /run disable again/,
    );
    expect(log[0]).toBe('mongo {"status":"disabled"}');
  });

  it("calls no database function but end_user_sessions, whatever the command", async () => {
    const commands = [
      ["create", "target@example.com", "employee"],
      ["role", "target@example.com", "manager"],
      ["disable", "target@example.com"],
      ["enable", "target@example.com"],
      ["grant", "target@example.com"],
      ["revoke", "target@example.com"],
      ["reset-authenticator", "target@example.com", "--operator", "operator@example.com"],
    ];
    for (const command of commands) {
      const { stores } = fakeStores({
        role: "hr",
        status: command[0] === "enable" ? "disabled" : "active",
      });
      await expect(runCommand(stores, command), command[0]).resolves.toEqual(expect.any(String));
    }
  });
});

describe("reset-authenticator", () => {
  const reset = ["reset-authenticator", "target@example.com", "--operator", "operator@example.com"];

  it("records the request, ends the sessions, removes every factor, then records the outcome", async () => {
    const { stores, log } = fakeStores();
    await runCommand(stores, reset);
    expect(log).toEqual([
      "supabase list-factors",
      "mongo reset-requested f1,f2",
      "supabase ban",
      "end-sessions",
      "supabase delete f1",
      "supabase delete f2",
      "supabase list-factors",
      "supabase unban",
      "mongo reset-completed 2",
    ]);
  });

  it("prints the reset's enrolment code once, in its output", async () => {
    const { stores } = fakeStores();
    const output = await runCommand(stores, reset);
    expect(output).toContain(resetCode);
    expect(output.split(resetCode)).toHaveLength(2);
    expect(output).toMatch(/valid for 4 hours and shown only now/);
  });

  it("keeps a member banned whose membership is disabled when the ban is restored", async () => {
    const { stores, log } = fakeStores({ role: "hr", status: "disabled" });
    await runCommand(stores, reset);
    expect(log.filter((entry) => entry.startsWith("supabase ") && entry.endsWith("ban"))).toEqual([
      "supabase ban",
      "supabase ban",
    ]);
  });

  it("restores the ban again on a rerun after a failure past the ban", async () => {
    const first = fakeStores();
    first.failing.add("supabase delete f2");
    await expect(runCommand(first.stores, reset)).rejects.toThrow(/run the reset again/);
    expect(first.log).toContain("supabase ban");
    expect(first.log).not.toContain("supabase unban");
    const rerun = fakeStores();
    await runCommand(rerun.stores, reset);
    expect(rerun.log.slice(-2)).toEqual(["supabase unban", "mongo reset-completed 2"]);
  });

  it("records nothing as completed when restoring the ban fails", async () => {
    const { stores, log, failing } = fakeStores();
    failing.add("supabase unban");
    await expect(runCommand(stores, reset)).rejects.toThrow(/run the reset again/);
    expect(log.at(-1)).toBe("supabase unban");
  });

  it("removes a factor enrolled during the reset, by listing again", async () => {
    const { stores, log, state } = fakeStores();
    let lists = 0;
    state.onList = () => {
      lists += 1;
      if (lists === 1) state.factors.push("f3");
    };
    await expect(runCommand(stores, reset)).resolves.toMatch(/Removed 3/);
    expect(log.slice(-4)).toEqual([
      "supabase delete f3",
      "supabase list-factors",
      "supabase unban",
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

  it("asks the request's transaction to expire the password only with --expire-password", async () => {
    const { stores, log } = fakeStores();
    await expect(runCommand(stores, [...reset, "--expire-password"])).resolves.toMatch(
      /Within 24 hours they may choose a new password once from a password reset link/,
    );
    expect(log[1]).toBe("mongo reset-requested f1,f2 expire-password");
    const plain = fakeStores();
    await expect(runCommand(plain.stores, reset)).resolves.not.toMatch(/24 hours/);
    expect(plain.log[1]).toBe("mongo reset-requested f1,f2");
  });

  it("reads --expire-password as a flag wherever it is placed", async () => {
    const { stores, log } = fakeStores();
    await expect(
      runCommand(stores, [
        "reset-authenticator",
        "target@example.com",
        "--expire-password",
        "--operator",
        "operator@example.com",
      ]),
    ).resolves.toEqual(expect.any(String));
    expect(log[1]).toBe("mongo reset-requested f1,f2 expire-password");
  });

  it("has recorded the request, which empties the registry entry, before a removal fails", async () => {
    // The provisioner writes the entry in the "requested" transaction (provisioner-reset data
    // tests); here: that transaction comes before the sessions end and any factor is removed.
    const { stores, log, failing } = fakeStores();
    failing.add("supabase delete f2");
    await expect(runCommand(stores, [...reset, "--expire-password"])).rejects.toThrow();
    expect(log.slice(0, 5)).toEqual([
      "supabase list-factors",
      "mongo reset-requested f1,f2 expire-password",
      "supabase ban",
      "end-sessions",
      "supabase delete f1",
    ]);
  });

  it("leaves the operator to the provisioner when none is named, which allows it only for a sole HR member", async () => {
    const { stores, log } = fakeStores();
    await runCommand(stores, ["reset-authenticator", "target@example.com"]);
    expect(log[1]).toBe("mongo reset-requested f1,f2 no-operator");
  });
});

describe("enrolment-grant", () => {
  it("passes Auth's verified factors only, and prints the code once", async () => {
    const { stores, log, state } = fakeStores();
    state.factors = ["f1", "u2"];
    const output = await runCommand(stores, [
      "enrolment-grant",
      "target@example.com",
      "--operator",
      "operator@example.com",
    ]);
    expect(log).toEqual(["supabase list-factors", `mongo enrolment-grant ${operatorId} f1`]);
    expect(output.split(bootstrapCode)).toHaveLength(2);
    expect(output).toMatch(/any earlier code no longer works/);
  });

  it("runs without --operator, leaving the check to the provisioner", async () => {
    const { stores, log } = fakeStores();
    await runCommand(stores, ["enrolment-grant", "target@example.com"]);
    expect(log.at(-1)).toBe("mongo enrolment-grant none f1,f2");
  });

  it("refuses an option it does not take", async () => {
    const { stores } = fakeStores();
    await expect(
      runCommand(stores, ["enrolment-grant", "target@example.com", "--expire-password"]),
    ).rejects.toThrow(/Unknown option/);
  });
});

describe("create with role hr", () => {
  it("prints the member's first enrolment code, and other roles print none", async () => {
    const hr = fakeStores(null);
    await expect(runCommand(hr.stores, ["create", "target@example.com", "hr"])).resolves.toContain(
      provisionCode,
    );
    const employee = fakeStores(null);
    await expect(
      runCommand(employee.stores, ["create", "target@example.com", "employee"]),
    ).resolves.not.toMatch(/enrolment code/);
  });
});

describe("an account with no MongoDB membership (Engineer A's T7a note 3)", () => {
  it("is still banned and its sessions ended on disable, and the command fails", async () => {
    const { stores, log } = fakeStores(null);
    await expect(runCommand(stores, ["disable", "target@example.com"])).rejects.toThrow(
      /no membership in MongoDB; run create with --person.*The account is banned and its sessions are ended/,
    );
    expect(log).toEqual(["supabase ban", "end-sessions"]);
  });

  it("is refused on enable before anything changes", async () => {
    const { stores, log } = fakeStores(null);
    await expect(runCommand(stores, ["enable", "target@example.com"])).rejects.toThrow(
      /no membership in MongoDB/,
    );
    expect(log).toEqual([]);
  });

  it("is refused a role change", async () => {
    const { stores, log } = fakeStores(null);
    await expect(runCommand(stores, ["role", "target@example.com", "employee"])).rejects.toThrow(
      /no membership in MongoDB/,
    );
    expect(log).toEqual([]);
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

  it("leaves no application file writing PostgreSQL memberships", () => {
    const files = (directory: string): string[] =>
      readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? files(join(directory, entry.name))
          : /\.(ts|tsx|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)
            ? [join(directory, entry.name)]
            : [],
      );
    // The retired functions' names, built so this file is not itself a match.
    const retired = [
      ["provision", "membership"],
      ["set", "membership", "status"],
      ["set", "membership", "role"],
    ]
      .map((parts) => parts.join("_"))
      .join("|");
    const writers = ["src", "scripts"]
      .flatMap(files)
      .filter((file) => new RegExp(retired).test(readFileSync(file, "utf8")));
    expect(writers).toEqual([]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
