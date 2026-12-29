import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FreshProofExpired } from "@/lib/auth/fresh-code";

vi.mock("server-only", () => ({}));

// The request's headers, as the browser sent them; only origin, host and sec-fetch-site are read.
let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));

const revalidatePath = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...args: unknown[]) => revalidatePath(...args) }));

const requireHrAction = vi.fn();
vi.mock("@/lib/auth/session", () => ({
  requireHrAction: (...a: unknown[]) => requireHrAction(...a),
}));

const changes = vi.hoisted(() => {
  class PolicyChangeRefused extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  const names = ["createPolicy", "savePolicyDraft", "publishPolicy", "discardPolicyDraft"] as const;
  const fns = Object.fromEntries(names.map((name) => [name, vi.fn()])) as Record<
    (typeof names)[number],
    ReturnType<typeof vi.fn>
  >;
  return { PolicyChangeRefused, fns };
});
vi.mock("@/lib/data/access/policy-changes", () => ({
  PolicyChangeRefused: changes.PolicyChangeRefused,
  // Not 300, so a test can tell the action asks for publishing's own window.
  freshPolicyChanges: { publishPolicy: 301 },
  ...changes.fns,
}));

const actions = await import("./actions");
const { fns, PolicyChangeRefused } = changes;

const policyId = "64b7f0c2a1b2c3d4e5f60710";
const viewerId = "00000000-0000-4000-8000-0000000000e1";
const caps = { authUserId: viewerId };
const proof = { authUserId: viewerId, at: 1 };
const sections = [{ heading: "Scope", body: "Everyone." }];

const form = (fields: Record<string, string | string[]>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    for (const one of Array.isArray(value) ? value : [value]) data.append(name, one);
  }
  return data;
};

const valid: Record<string, Record<string, string>> = {
  createPolicyAction: { slug: "annual-leave", title: "Annual leave" },
  savePolicyDraftAction: {
    id: policyId,
    version: "2",
    title: "Annual leave",
    sections: JSON.stringify(sections),
  },
  publishPolicyAction: { id: policyId, version: "3", changeNote: "First issue" },
  discardPolicyDraftAction: { id: policyId, version: "3" },
};

const kinds: [string, keyof typeof fns, number | null][] = [
  ["createPolicyAction", "createPolicy", null],
  ["savePolicyDraftAction", "savePolicyDraft", null],
  ["publishPolicyAction", "publishPolicy", 301],
  ["discardPolicyDraftAction", "discardPolicyDraft", null],
];

type Action = (previous: null, data: FormData) => Promise<Record<string, unknown>>;
const action = (name: string) => (actions as unknown as Record<string, Action>)[name]!;

const sameSite = () =>
  new Headers({
    origin: "http://127.0.0.1:3100",
    host: "127.0.0.1:3100",
    "sec-fetch-site": "same-origin",
  });

let logged: string[];

beforeEach(() => {
  requestHeaders = sameSite();
  requireHrAction.mockReset().mockResolvedValue({ viewer: {}, capabilities: caps, proof });
  revalidatePath.mockReset();
  for (const fn of Object.values(fns)) fn.mockReset().mockResolvedValue({ version: 4 });
  fns.createPolicy.mockResolvedValue({ policyId, version: 1 });
  logged = [];
  vi.spyOn(console, "warn").mockImplementation((line: unknown) => void logged.push(String(line)));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("each HR policy action", () => {
  it.each(kinds)("%s makes its one change when everything is in order", async (name, change) => {
    const result = await action(name)(null, form(valid[name]!));
    expect(result).toMatchObject({ kind: "ok" });
    expect(fns[change]).toHaveBeenCalledTimes(1);
    expect(revalidatePath).toHaveBeenCalledWith("/admin/policies", "layout");
    expect(revalidatePath).toHaveBeenCalledWith("/policies", "layout");
  });

  it.each(kinds)("%s asks the session for its own window", async (name, _change, window) => {
    await action(name)(null, form(valid[name]!));
    const [options] = requireHrAction.mock.calls[0]!;
    if (window === null) expect(options.freshWithin).toBeUndefined();
    else expect(options.freshWithin).toBe(window);
  });

  it("passes the proof to publishing and the capabilities to the rest", async () => {
    for (const [name, change, window] of kinds) {
      await action(name)(null, form(valid[name]!));
      expect(fns[change].mock.calls[0]![0], name).toBe(window === null ? caps : proof);
    }
    expect(fns.publishPolicy.mock.calls[0]).toEqual([
      proof,
      caps,
      policyId,
      3,
      "First issue",
      { requestId: expect.any(String) },
    ]);
  });

  it.each(kinds)("%s passes its own request id to the change", async (name, change) => {
    const result = await action(name)(null, form(valid[name]!));
    expect(fns[change].mock.calls[0]!.at(-1)).toEqual({ requestId: result.requestId });
  });

  it("gives create's new policy id back to the form", async () => {
    const result = await action("createPolicyAction")(null, form(valid.createPolicyAction!));
    expect(result).toMatchObject({ kind: "ok", policyId, version: 1 });
  });

  it("passes the draft's sections as sent, for the service to check", async () => {
    await action("savePolicyDraftAction")(null, form(valid.savePolicyDraftAction!));
    expect(fns.savePolicyDraft).toHaveBeenCalledWith(
      caps,
      policyId,
      2,
      { title: "Annual leave", sections },
      { requestId: expect.any(String) },
    );
  });
});

describe("a post from another site", () => {
  it.each(kinds)("%s is refused before the session is asked", async (name, change) => {
    requestHeaders = new Headers({ origin: "https://evil.example", host: "127.0.0.1:3100" });
    expect(await action(name)(null, form(valid[name]!))).toEqual({ kind: "forbidden" });
    expect(requireHrAction).not.toHaveBeenCalled();
    expect(fns[change]).not.toHaveBeenCalled();
  });
});

describe("a session the gate refuses", () => {
  it("tells the form to sign in again, and makes no change", async () => {
    requireHrAction.mockResolvedValue({
      response: NextResponse.json({ error: "signed-out" }, { status: 401 }),
    });
    const result = await action("createPolicyAction")(null, form(valid.createPolicyAction!));
    expect(result).toEqual({ kind: "signed-out" });
    expect(fns.createPolicy).not.toHaveBeenCalled();
  });

  it("asks for a fresh code back on the policy's own page", async () => {
    requireHrAction.mockResolvedValue({
      response: NextResponse.json({ error: "reauthenticate" }, { status: 403 }),
    });
    const result = await action("publishPolicyAction")(null, form(valid.publishPolicyAction!));
    expect(result).toMatchObject({ kind: "reauthenticate" });
    expect(String(result.to)).toContain(encodeURIComponent(`/admin/policies/${policyId}`));
    expect(requireHrAction.mock.calls[0]![0]).toMatchObject({
      returnTo: `/admin/policies/${policyId}`,
    });
  });
});

describe("a form that does not hold", () => {
  it.each([
    ["an unknown field", { ...valid.createPolicyAction, createdBy: "x" }, "createPolicyAction"],
    ["a missing title", { slug: "annual-leave" }, "createPolicyAction"],
    ["a bad id", { ...valid.discardPolicyDraftAction, id: "nope" }, "discardPolicyDraftAction"],
    [
      "a bad version",
      { ...valid.discardPolicyDraftAction, version: "0" },
      "discardPolicyDraftAction",
    ],
    [
      "sections that are not JSON",
      { ...valid.savePolicyDraftAction, sections: "[{" },
      "savePolicyDraftAction",
    ],
    [
      "sections that are not a list",
      { ...valid.savePolicyDraftAction, sections: "{}" },
      "savePolicyDraftAction",
    ],
  ])("is refused for %s, and makes no change", async (_, fields, name) => {
    const result = await action(name)(null, form(fields as Record<string, string>));
    expect(result).toMatchObject({ kind: "invalid" });
    for (const fn of Object.values(fns)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("a refused change", () => {
  it.each([
    ["not_authorized", { kind: "forbidden" }],
    ["invalid_input", { kind: "invalid", message: "Nope." }],
    ["conflict", { kind: "conflict", message: "Nope." }],
    ["not_found", { kind: "not_found" }],
    ["busy", { kind: "busy" }],
    ["unavailable", { kind: "unavailable" }],
  ])("%s becomes its result, logged with the request id only", async (code, expected) => {
    fns.discardPolicyDraft.mockRejectedValue(new PolicyChangeRefused(code, "Nope."));
    const result = await action("discardPolicyDraftAction")(
      null,
      form(valid.discardPolicyDraftAction!),
    );
    expect(result).toEqual(expected);
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0]!)).toMatchObject({ action: "discardPolicyDraft", outcome: code });
    expect(logged[0]).not.toContain("Nope.");
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("asks for a new code when the code runs out after the session's check, as for an old one", async () => {
    requireHrAction.mockResolvedValueOnce({
      response: NextResponse.json({ error: "reauthenticate" }, { status: 403 }),
    });
    const asked = await action("publishPolicyAction")(null, form(valid.publishPolicyAction!));
    fns.publishPolicy.mockImplementationOnce(async () => {
      throw new FreshProofExpired(requireHrAction.mock.calls.at(-1)![0].returnTo);
    });
    const ranOut = await action("publishPolicyAction")(null, form(valid.publishPolicyAction!));
    expect(ranOut).toEqual(asked);
    expect(ranOut).toMatchObject({ kind: "reauthenticate" });
    expect(revalidatePath).not.toHaveBeenCalled();
    fns.publishPolicy.mockRejectedValueOnce(new TypeError("A fresh proof is required."));
    expect(await action("publishPolicyAction")(null, form(valid.publishPolicyAction!))).toEqual({
      kind: "unavailable",
    });
  });

  it("an unexpected failure is unavailable, and nothing of it reaches the form", async () => {
    fns.publishPolicy.mockRejectedValue(new Error("connection string leaked"));
    const result = await action("publishPolicyAction")(null, form(valid.publishPolicyAction!));
    expect(result).toEqual({ kind: "unavailable" });
    expect(logged.join("")).not.toContain("leaked");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
