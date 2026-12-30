import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it, vi } from "vitest";

// The policy module is server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

const { resetMarginSeconds, secondFactorState } = await import("./policy");

const totp = (id: string) => ({ id, type: "totp" });
const session = (
  aal: "aal1" | "aal2",
  verifiedFactors: { id: string; type: string }[],
  issuedAt = 1_800_000_000,
) => ({ aal, verifiedFactors, issuedAt });

describe("an HR member's two-factor standing", () => {
  it("is ok at aal2 when every verified factor is a trusted TOTP factor", () => {
    expect(secondFactorState(session("aal2", [totp("t1")]), { trustedFactorIds: ["t1"] })).toBe(
      "ok",
    );
  });

  it("needs the challenge at aal1 with trusted factors", () => {
    expect(secondFactorState(session("aal1", [totp("t1")]), { trustedFactorIds: ["t1"] })).toBe(
      "challenge",
    );
  });

  it("needs enrolment without any verified factor, whatever the registry lists", () => {
    expect(secondFactorState(session("aal1", []), null)).toBe("enrol");
    // A registry id with no verified factor is no trusted factor.
    expect(secondFactorState(session("aal2", []), { trustedFactorIds: ["t1"] })).toBe("enrol");
  });

  it.each([
    ["an untrusted TOTP factor", [totp("t1"), totp("t2")], ["t1"]],
    ["no registry entry", [totp("t1")], undefined],
    // A factor of another type is never invisible to the rule.
    [
      "a verified phone factor beside a trusted TOTP factor",
      [totp("t1"), { id: "p1", type: "phone" }],
      ["t1", "p1"],
    ],
  ])("needs a reset with %s, even at aal2", (_case, factors, trusted) => {
    expect(
      secondFactorState(session("aal2", factors), trusted ? { trustedFactorIds: trusted } : null),
    ).toBe("reset-needed");
  });

  it("refuses a token issued no later than five seconds after the last reset", () => {
    const resetAt = new Date(1_800_000_000_750); // milliseconds; floor to seconds is 1_800_000_000
    const earliest = 1_800_000_000 + resetMarginSeconds;
    const trust = { trustedFactorIds: ["t1"], resetAt };
    expect(secondFactorState(session("aal2", [totp("t1")], earliest - 1), trust)).toBe(
      "reset-needed",
    );
    expect(secondFactorState(session("aal2", [totp("t1")], earliest), trust)).toBe("reset-needed");
    expect(secondFactorState(session("aal2", [totp("t1")], earliest + 1), trust)).toBe("ok");
  });
});

const root = process.cwd();

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.(ts|tsx|mts|js|mjs)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [relative(root, path).split(sep).join("/")]
      : [];
  });
}

const collectionName = ["factor", "Trust"].join("");

/**
 * The application files that may name the trust registry: where it is defined, created, granted,
 * read and written. Anything else naming it could change which factors count as trusted. The
 * list is of exact files; tests/data/support.ts is the only test-side writer, and the integration
 * fixtures go through provisioner.trustFactors. src, scripts and tests are all scanned.
 */
const allowed = [
  "src/lib/data/internal/collections.ts",
  "src/lib/data/internal/migrations/0005-factor-trust.ts",
  "src/lib/data/internal/migrations/0008-factor-trust-password-expiry.ts",
  "src/lib/data/internal/migrations/index.ts",
  "src/lib/data/internal/security/roles.ts",
  "src/lib/data/internal/policy.ts",
  // Reads resetAt alone, on the application login, so a code issued before a reset never counts.
  "src/lib/data/internal/enrolment-uses.ts",
  // The provisioner's transaction context and commands write it; the people service's context
  // never reaches it (see the scans below).
  "src/lib/data/internal/privileged/transaction.ts",
  "src/lib/data/internal/provisioner/provisioner.ts",
  "tests/data/support.ts",
];

function namers(files: ReadonlyMap<string, string>): string[] {
  return [...files]
    .filter(([path, text]) => text.includes(collectionName) && !allowed.includes(path))
    .map(([path]) => path);
}

describe("the trust registry", () => {
  it("is named only where it is defined, created, granted, read and written", () => {
    const files = new Map(
      ["src", "scripts", "tests"]
        .flatMap((directory) => {
          try {
            return sourceFiles(join(root, directory));
          } catch {
            return [];
          }
        })
        .filter(
          (file) =>
            !file.startsWith("tests/") ||
            file === "tests/data/support.ts" ||
            !/\.test\./.test(file),
        )
        .map((file) => [file, readFileSync(join(root, file), "utf8")]),
    );
    expect(namers(files)).toEqual([]);
  });

  it("would catch another file naming it (fixture)", () => {
    const fixture = new Map([
      ["src/app/example.ts", `db.collection("${collectionName}")`],
      ["tests/integration/support.ts", `collections.${collectionName}`],
      ["src/lib/data/internal/policy.ts", `collections.${collectionName}`],
    ]);
    expect(namers(fixture)).toEqual(["src/app/example.ts", "tests/integration/support.ts"]);
  });
});

/** Every application source file under src that names `text`, outside tests. */
function filesNaming(text: string): string[] {
  return sourceFiles(join(root, "src")).filter((file) =>
    readFileSync(join(root, file), "utf8").includes(text),
  );
}

describe("using a password expiry", () => {
  const transaction = readFileSync(
    join(root, "src/lib/data/internal/privileged/transaction.ts"),
    "utf8",
  );
  const peopleService = readFileSync(
    join(root, "src/lib/data/internal/privileged/people-service.ts"),
    "utf8",
  );
  const roles = readFileSync(join(root, "src/lib/data/internal/security/roles.ts"), "utf8");

  it("never reaches the trust registry from the people service's context", () => {
    // The provisioner's own handle is the only registry handle in the transaction module.
    expect([
      ...transaction.matchAll(new RegExp(`collections\\.${collectionName}\\b`, "g")),
    ]).toHaveLength(1);
    expect(transaction).toContain(
      `factorTrust: bind(db.collection<StoredDocument>(collections.${collectionName})`,
    );
    const peopleAdmin = roles.slice(
      roles.indexOf("export const peopleAdminRole"),
      roles.indexOf("export const provisionerRole"),
    );
    expect(peopleAdmin).not.toContain(`collections.${collectionName}`);
  });

  it("is one insert of a use record, behind recordPasswordExpiryUse", () => {
    const use = transaction.slice(transaction.indexOf("async recordPasswordExpiryUse("));
    const body = use.slice(0, use.indexOf("async touchGuards("));
    expect([...body.matchAll(/\bexpiryUses\.(\w+)\s*\(/g)].map((m) => m[1])).toEqual(["insertOne"]);
    expect([...transaction.matchAll(/\bexpiryUses\.(\w+)\s*\(/g)]).toHaveLength(1);
  });

  it("is called by one people-service method, reached only from its access module", () => {
    expect(peopleService).not.toContain(collectionName);
    expect(peopleService.match(/\btx\.recordPasswordExpiryUse\s*\(/g)).toHaveLength(1);
    expect(filesNaming("recordPasswordExpiryUse").sort()).toEqual([
      "src/lib/data/internal/privileged/people-service.ts",
      "src/lib/data/internal/privileged/transaction.ts",
    ]);
    expect(filesNaming("usePasswordExpiry").sort()).toEqual([
      "src/lib/data/access/password-expiry.ts",
      "src/lib/data/internal/privileged/people-service.ts",
    ]);
    expect(filesNaming("consumePasswordExpiry").sort()).toEqual([
      "src/app/auth/update-password/route.ts",
      "src/lib/data/access/password-expiry.ts",
    ]);
  });

  it("names the use records only where they are defined, created, granted, read and inserted", () => {
    expect(filesNaming("collections.passwordExpiryUses").sort()).toEqual([
      "src/lib/data/internal/collections.ts",
      "src/lib/data/internal/migrations/0008-factor-trust-password-expiry.ts",
      "src/lib/data/internal/policy.ts",
      "src/lib/data/internal/privileged/transaction.ts",
      "src/lib/data/internal/security/roles.ts",
    ]);
  });
});

describe("the authenticator settings", () => {
  const config = readFileSync(join(root, "supabase", "config.toml"), "utf8");

  /** The key/value lines of one [section] of the config, up to the next section. */
  function section(name: string): Record<string, string> {
    const start = config.indexOf(`\n[${name}]\n`);
    if (start < 0) return {};
    const rest = config.slice(start + name.length + 4);
    const end = rest.search(/\n\[/);
    const body = end < 0 ? rest : rest.slice(0, end);
    return Object.fromEntries(
      [...body.matchAll(/^\s*([a-z_]+)\s*=\s*(.+?)\s*$/gm)].map((match) => [match[1], match[2]]),
    );
  }

  it("enable TOTP, with at most two authenticators per account", () => {
    expect(section("auth.mfa.totp")).toMatchObject({
      enroll_enabled: "true",
      verify_enabled: "true",
    });
    expect(section("auth.mfa").max_enrolled_factors).toBe("2");
  });

  // Pinned so a change is a reviewed one; the values sit above the suite's own use. MFA verify has
  // no rate limit here: the hook pinned below bounds it.
  it("pin the Auth rate limits the second factor relies on", () => {
    expect(section("auth.rate_limit")).toMatchObject({
      token_refresh: "150",
      sign_in_sign_ups: "150",
      token_verifications: "60",
    });
  });

  // The only bound on guessing authenticator codes. Disabling the hook, removing it or pointing it
  // elsewhere is a reviewed change.
  it("enable the MFA verification attempt hook on its own function", () => {
    expect(section("auth.hook.mfa_verification_attempt")).toEqual({
      enabled: "true",
      uri: '"pg-functions://postgres/auth_hooks/mfa_verification_attempt"',
    });
  });

  // Auth's own check on a password change made directly against it, outside the application's
  // password gates: a sign-in within the last 24 hours, and aal2 for an account with a factor.
  it("keep Auth's recent sign-in check on password changes", () => {
    expect(section("auth.email").secure_password_change).toBe("true");
  });

  // The hook's schema and its attempts are never reachable through the Data API.
  it("keep auth_hooks out of the API's schemas and search path", () => {
    const api = section("api");
    expect(api.schemas).toBe('["public", "graphql_public"]');
    expect(api.extra_search_path).toBe('["public", "extensions"]');
    expect(config).not.toMatch(/^\s*schemas\s*=.*auth_hooks/m);
  });

  it("keep every other factor type off", () => {
    for (const other of ["auth.mfa.phone", "auth.mfa.web_authn"]) {
      expect(section(other), other).toMatchObject({
        enroll_enabled: "false",
        verify_enabled: "false",
      });
    }
    const types = [...config.matchAll(/^\[auth\.mfa\.([a-z_]+)\]$/gm)].map((match) => match[1]);
    expect(types.sort()).toEqual(["phone", "totp", "web_authn"]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
