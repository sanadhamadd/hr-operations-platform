import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

import {
  declaration,
  type EnrolmentContext,
  resetMarginMs,
  runCommand,
  type Stores,
} from "./provisioning";

vi.mock("server-only", () => ({}));

const memberId = "00000000-0000-4000-8000-000000000001";
const operatorId = "00000000-0000-4000-8000-000000000002";
const oldId = "00000000-0000-4000-8000-0000000000f1";
const newId = "00000000-0000-4000-8000-0000000000f2";
const grantId = "0123456789abcdef01234567";
const at = (minutes: number, ms = 0) => new Date(Date.UTC(2026, 11, 30, 9, minutes) + ms);
const factor = (id: string, created: Date, extra: object = {}) => ({
  id,
  factor_type: "totp",
  status: "verified",
  // Anyone can choose the name, and Auth never lists the secret: neither may be printed.
  friendly_name: "Work phone",
  totp: { secret: "JBSWY3DPEHPK3PXP" },
  created_at: created.toISOString(),
  ...extra,
});
// The factor was created a minute before its setup's use record, after the reset at 9:00.
const enrolled = factor(newId, at(10));
const base: EnrolmentContext = {
  trust: { version: 2, trustedFactorIds: [], resetAt: at(0) },
  grant: {
    grantId,
    reason: "reset",
    issuedBy: operatorId,
    createdAt: at(1),
    allowedUntil: at(241),
  },
  use: { grantId, factorId: newId, usedAt: at(11) },
};

function setup(factors: object[], context: Partial<EnrolmentContext> = {}, answers = ["", ""]) {
  const users = [
    { id: memberId, email: "member@example.com" },
    { id: operatorId, email: "operator@example.com" },
  ];
  const listUsers = vi.fn(async () => ({ data: { users }, error: null }));
  const listFactors = async () => ({ data: { factors }, error: null });
  const admin = {
    auth: { admin: { listUsers, mfa: { listFactors } } },
  } as unknown as SupabaseClient;
  const confirmEnrolment = vi.fn(async () => ({ bootstrap: false }));
  const provisioner = { enrolmentContext: async () => ({ ...base, ...context }), confirmEnrolment };
  const shown: string[] = [];
  const asked: string[] = [];
  const terminal = {
    show: (text: string) => void shown.push(text),
    ask: async (question: string) => (asked.push(question), answers[asked.length - 1] ?? ""),
  };
  const stores = { admin, provisioner, terminal } as unknown as Stores;
  const run = (...extra: string[]) =>
    runCommand(stores, ["confirm-enrolment", "member@example.com", ...extra]);
  return { run, stores, terminal, confirmEnrolment, listUsers, shown, asked };
}

const agreed = ["Member@Example.com ", "yes"];

describe("confirm-enrolment", () => {
  it("shows the setup first, asks twice, then confirms by the entry's version", async () => {
    // A stale id with no factor behind it stays; the provisioner keeps it.
    const trust = { version: 2, trustedFactorIds: [oldId], resetAt: at(0) };
    const { run, confirmEnrolment, shown, asked } = setup([enrolled], { trust }, agreed);
    const output = await run("--operator", "operator@example.com");
    expect(confirmEnrolment).toHaveBeenCalledWith(memberId, operatorId, {
      factorId: newId,
      factorCreatedAt: at(10),
      version: 2,
    });
    const lines = shown[0].split("\n");
    expect(lines[0]).toBe("Set up through the app with a one-time code: yes");
    expect(lines[3]).toMatch(
      /^App setup: 2026-12-30T09:11:00\.000Z, \d+ (minute|hour|day)\(s\) ago$/,
    );
    expect(lines[4]).toContain(`issued by account ${operatorId}`);
    expect(asked[1]).toContain(declaration);
    expect(output).toContain(`Confirmed authenticator ${newId}`);
    const printed = [...shown, output].join("\n");
    expect(printed).not.toContain("JBSWY3DPEHPK3PXP");
    expect(printed).not.toContain("Work phone");
  });

  it("passes no version for a member with no registry entry", async () => {
    const { run, confirmEnrolment } = setup([enrolled], { trust: null }, agreed);
    await run();
    expect(confirmEnrolment).toHaveBeenCalledWith(
      memberId,
      null,
      expect.objectContaining({ version: null }),
    );
  });

  const created = (date: Date) => [factor(newId, date)];
  it.each([
    [
      "no verified factor",
      [factor(newId, at(10), { status: "unverified" })],
      {},
      "hasn't finished setting up the app",
    ],
    ["two verified factors", [factor(oldId, at(5)), enrolled], {}, "exactly one"],
    [
      "a verified factor of another type",
      [factor(newId, at(10), { factor_type: "phone" })],
      {},
      "exactly one",
    ],
    [
      "a trusted factor already",
      [factor(oldId, at(5)), enrolled],
      { trust: { version: 2, trustedFactorIds: [oldId] } },
      "already has a trusted",
    ],
    // A use before the reset comes with a factor created before it, refused here first.
    [
      "a use before the reset",
      [enrolled],
      { trust: { version: 2, trustedFactorIds: [], resetAt: at(12) } },
      "before the last reset",
    ],
    [
      "a factor at the reset's margin",
      created(new Date(at(0).getTime() + resetMarginMs)),
      {},
      "before the last reset",
    ],
  ])(
    "refuses %s, pointing to a reset where it applies",
    async (_name, factors, context, message) => {
      const { run, confirmEnrolment, asked } = setup(factors, context, agreed);
      await expect(run()).rejects.toThrow(message);
      expect(asked).toEqual([]);
      expect(confirmEnrolment).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a factor planted without the code: no use record", [enrolled], { use: null }, "no setup"],
    [
      "a use naming another factor",
      [enrolled],
      { use: { ...base.use!, factorId: oldId } },
      "no setup",
    ],
    [
      "a use of an older grant",
      [enrolled],
      { use: { ...base.use!, grantId: "0123456789abcdef01234566" } },
      "not the newest",
    ],
    ["no grant", [enrolled], { grant: null }, "not the newest"],
    [
      "a newest code from before the reset",
      [enrolled],
      { trust: { version: 2, trustedFactorIds: [], resetAt: at(1) } },
      "predates the last reset",
    ],
    [
      "a use over 5 s before its code",
      [enrolled],
      { grant: { ...base.grant!, createdAt: at(11, 5_001) } },
      "while the code was valid",
    ],
    [
      "a use after its code expired",
      [enrolled],
      { grant: { ...base.grant!, allowedUntil: at(11, -1) } },
      "while the code was valid",
    ],
    [
      "a factor created over 2 minutes before its use",
      created(at(9, -1)),
      {},
      "not created during",
    ],
    ["a factor created over 5 s after its use", created(at(11, 5_001)), {}, "not created during"],
  ])("refuses %s, after showing no setup", async (_name, factors, context, message) => {
    const { run, confirmEnrolment, asked, shown } = setup(factors, context, agreed);
    await expect(run()).rejects.toThrow(message);
    expect(shown[0].split("\n")[0]).toBe("Set up through the app with a one-time code: no");
    expect(asked).toEqual([]);
    expect(confirmEnrolment).not.toHaveBeenCalled();
  });

  it.each([
    ["exactly 2 minutes before", at(9)],
    ["exactly 5 s after", at(11, 5_000)],
    [
      "2 minutes before a use 5 s before its code",
      at(9),
      { grant: { ...base.grant!, createdAt: at(11, 5_000) } },
    ],
  ] as [string, Date, Partial<EnrolmentContext>?][])(
    "accepts a factor created %s its use",
    async (_name, date, context = {}) => {
      const { run, confirmEnrolment } = setup(created(date), context, agreed);
      await run();
      expect(confirmEnrolment).toHaveBeenCalled();
    },
  );

  it.each([
    ["another email", ["other@example.com", "yes"], "does not match"],
    ["a no", ["member@example.com", "no"], "not yes"],
    ["an empty answer", ["member@example.com", ""], "not yes"],
  ])("changes nothing on %s", async (_name, answers, message) => {
    const { run, confirmEnrolment } = setup([enrolled], {}, answers);
    await expect(run()).rejects.toThrow(`${message}. Nothing changed.`);
    expect(confirmEnrolment).not.toHaveBeenCalled();
  });

  it("shows no setup time for a use naming another factor, and a bootstrap issuer as none", async () => {
    const use = { ...base.use!, factorId: oldId };
    const grant = { ...base.grant!, issuedBy: "none" };
    const { run, shown } = setup([enrolled], { use, grant }, agreed);
    await expect(run()).rejects.toThrow("no setup");
    expect(shown[0]).toContain("App setup: none names this authenticator");
    expect(shown[0]).not.toContain(at(11).toISOString());
    expect(shown[0]).toContain("issued by none (bootstrap)");
  });

  it("trusts only the factor the operator saw, when another is verified during the questions", async () => {
    const factors: object[] = [enrolled];
    const { run, confirmEnrolment, terminal } = setup(factors, {}, agreed);
    const ask = terminal.ask;
    terminal.ask = async (question: string) => {
      factors.push(factor(oldId, at(12)));
      return ask(question);
    };
    await run();
    expect(confirmEnrolment).toHaveBeenCalledTimes(1);
    expect(confirmEnrolment).toHaveBeenCalledWith(
      memberId,
      null,
      expect.objectContaining({ factorId: newId }),
    );
  });

  it("sends an unfinished setup back to the setup page or a new code, not to a reset", async () => {
    const { run } = setup([factor(newId, at(10), { status: "unverified" })], {}, agreed);
    const error = await run().catch((caught: Error) => caught);
    expect(String(error)).toContain("enrolment-grant");
    expect(String(error)).not.toContain("reset-authenticator");
    const two = setup([factor(oldId, at(5)), enrolled], {}, agreed);
    await expect(two.run()).rejects.toThrow("reset-authenticator");
  });

  it("refuses an interrupted question as no answer, and changes nothing", async () => {
    const { run, confirmEnrolment, terminal } = setup([enrolled], {}, agreed);
    terminal.ask = async () => {
      throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    };
    await expect(run()).rejects.toThrow("Not confirmed: no answer was given. Nothing changed.");
    expect(confirmEnrolment).not.toHaveBeenCalled();
  });

  it("refuses with no terminal attached, before reading anything", async () => {
    const { stores, listUsers, confirmEnrolment } = setup([enrolled], {}, agreed);
    await expect(
      runCommand({ ...stores, terminal: null }, ["confirm-enrolment", "member@example.com"]),
    ).rejects.toThrow("needs a terminal");
    expect(listUsers).not.toHaveBeenCalled();
    expect(confirmEnrolment).not.toHaveBeenCalled();
  });

  it("has no option that skips the questions", async () => {
    for (const flag of ["--yes", "--force"]) {
      const { run } = setup([enrolled], {}, agreed);
      await expect(run(flag, "true")).rejects.toThrow("Unknown option");
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
