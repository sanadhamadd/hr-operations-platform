import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { FreshProofExpired } from "@/lib/auth/fresh-code";

import { safeReturnTo } from "@/lib/auth/redirect";
import { freshChallengePath } from "@/lib/auth/two-factor";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const mocks = vi.hoisted(() => {
  class RequestChangeRefused extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    RequestChangeRefused,
    sameOrigin: true,
    requireEmployeeAccess: vi.fn(),
    requireHrAction: vi.fn(),
    decideManagerStep: vi.fn(),
  };
});

vi.mock("@/lib/auth/request-origin", () => ({ sameOriginAction: async () => mocks.sameOrigin }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({
  requireEmployeeAccess: mocks.requireEmployeeAccess,
  requireHrAction: mocks.requireHrAction,
}));
vi.mock("@/lib/data/access/request-changes", () => ({
  RequestChangeRefused: mocks.RequestChangeRefused,
  decideManagerStep: mocks.decideManagerStep,
  requestFreshChanges: { decideManagerStep: 300 },
}));

const { decideManagerStepAction } = await import("./actions");

/*
 * The manager's decision: the origin, then the session (no code for a manager: managers have no
 * second factor; a code from the last five minutes for an HR member), then exactly the listed
 * fields. Whether this member may decide is the service's to say, in its
 * transaction: a self-decision (F8) or a request that isn't waiting on them arrives as a refusal.
 */

const id = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const caps = { authUserId: "manager", role: "manager", isHr: false };
const fields = { id, version: "2", stepIndex: "0", stepKind: "manager", outcome: "approved" };

const post = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(values)) data.append(name, value);
  return decideManagerStepAction(null, data);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sameOrigin = true;
  mocks.requireEmployeeAccess.mockResolvedValue({ capabilities: caps });
  mocks.decideManagerStep.mockResolvedValue({ version: 3 });
});

describe("a manager's decision", () => {
  it("refuses a post from another site before the session", async () => {
    mocks.sameOrigin = false;
    expect(await post(fields)).toEqual({ kind: "forbidden" });
    expect(mocks.requireEmployeeAccess).not.toHaveBeenCalled();
  });

  it("passes the binding exactly, with an optional note", async () => {
    const result = await post({ ...fields, note: "Enjoy the trip." });
    expect(result).toMatchObject({ kind: "ok", version: 3 });
    expect(mocks.decideManagerStep).toHaveBeenCalledWith(
      null,
      caps,
      { requestId: id, version: 2, stepIndex: 0, stepKind: "manager", outcome: "approved" },
      { note: "Enjoy the trip.", requestId: (result as { requestId: string }).requestId },
    );
    await post({ ...fields, note: "" });
    expect(mocks.decideManagerStep.mock.calls[1]![3]).toMatchObject({ note: undefined });
    // A manager who isn't HR is never asked for a code.
    expect(mocks.requireHrAction).not.toHaveBeenCalled();
  });

  it.each([
    ["an unknown field", { ...fields, reason: "x" }],
    ["the HR step", { ...fields, stepKind: "hr" }],
    ["a bad id", { ...fields, id: "../admin" }],
    ["a bad version", { ...fields, version: "0" }],
    ["no outcome", { id, version: "2", stepIndex: "0", stepKind: "manager" }],
    ["a reject with no reason", { ...fields, outcome: "rejected", note: "  " }],
  ])("refuses %s with no change", async (_label, values) => {
    expect(await post(values)).toMatchObject({ kind: "invalid" });
    expect(mocks.decideManagerStep).not.toHaveBeenCalled();
  });

  it.each([
    // Their own request, by account or by person (F8).
    ["not_authorized", "forbidden"],
    // Not their report now, or no such request (F13).
    ["not_found", "not_found"],
    ["changed", "changed"],
    ["already_decided", "already_decided"],
    ["rate_limited", "rate_limited"],
    ["busy", "busy"],
    // A code the pages don't know says only that it didn't go through.
    ["conflict", "unavailable"],
  ])("maps the service's %s to %s", async (code, kind) => {
    mocks.decideManagerStep.mockRejectedValue(new mocks.RequestChangeRefused(code, "No."));
    expect(await post(fields)).toEqual({ kind });
  });

  it("shows the service's invalid_input beside the note, in its words", async () => {
    mocks.decideManagerStep.mockRejectedValue(
      new mocks.RequestChangeRefused("invalid_input", "The note is too long."),
    );
    expect(await post({ ...fields, note: "x" })).toEqual({
      kind: "invalid",
      field: "note",
      message: "The note is too long.",
    });
  });

  it("sends a member made HR since the session was read for a code, back to this page", async () => {
    // The session said manager, so no code was asked; the service read HR and wrote nothing.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.decideManagerStep.mockRejectedValue(
      new mocks.RequestChangeRefused("fresh_code_needed", "A recent code is needed."),
    );
    expect(await post(fields)).toEqual({
      kind: "reauthenticate",
      to: freshChallengePath(`/approvals/${id}`),
    });
    expect(mocks.requireHrAction).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("says only unavailable when the change fails for any other reason", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.decideManagerStep.mockRejectedValue(new Error("connect ECONNREFUSED db.internal"));
    expect(await post(fields)).toEqual({ kind: "unavailable" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("db.internal");
    warn.mockRestore();
  });
});

describe("an HR member's decision as the requester's manager", () => {
  const hrCaps = { authUserId: "hr-manager", role: "hr", isHr: true };
  const page = `/approvals/${id}`;
  const reauthenticate = () => ({
    response: NextResponse.json({ error: "reauthenticate" }, { status: 403 }),
  });

  beforeEach(() => {
    mocks.requireEmployeeAccess.mockResolvedValue({ capabilities: hrCaps });
  });

  it("asks for a code when there is none, returning to this request's page", async () => {
    mocks.requireHrAction.mockResolvedValue(reauthenticate());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await post(fields)).toEqual({ kind: "reauthenticate", to: freshChallengePath(page) });
    expect(mocks.requireHrAction).toHaveBeenCalledExactlyOnceWith({
      freshWithin: 300,
      returnTo: page,
    });
    expect(mocks.decideManagerStep).not.toHaveBeenCalled();
    // The challenge sends the member back only to a page it accepts.
    expect(safeReturnTo(page, "/home")).toBe(page);
    warn.mockRestore();
  });

  it("asks for a new code when the code runs out after the session's check, as for an old one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.requireHrAction.mockResolvedValue(reauthenticate());
    const asked = await post(fields);
    mocks.requireHrAction.mockResolvedValue({ capabilities: hrCaps, proof: { at: 1 } });
    mocks.decideManagerStep.mockImplementationOnce(async () => {
      throw new FreshProofExpired(page);
    });
    expect(await post(fields)).toEqual(asked);
    expect(asked).toEqual({ kind: "reauthenticate", to: freshChallengePath(page) });
    mocks.decideManagerStep.mockRejectedValueOnce(new TypeError("A fresh proof is required."));
    expect(await post(fields)).toEqual({ kind: "unavailable" });
    warn.mockRestore();
  });

  it("asks again when the code is older than five minutes, and reads no field first", async () => {
    // requireHrAction answers the same for no code and an old one; what it is asked is the window.
    mocks.requireHrAction.mockResolvedValue(reauthenticate());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await post({ ...fields, reason: "an unlisted field" })).toMatchObject({
      kind: "reauthenticate",
    });
    expect(mocks.requireHrAction.mock.calls[0]![0]).toMatchObject({ freshWithin: 300 });
    expect(mocks.decideManagerStep).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("returns a bad id to the queue, not to a page made from it", async () => {
    mocks.requireHrAction.mockResolvedValue(reauthenticate());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await post({ ...fields, id: "../admin" });
    expect(mocks.requireHrAction.mock.calls[0]![0]).toMatchObject({ returnTo: "/approvals" });
    warn.mockRestore();
  });

  it("decides with a fresh code, passing its proof and the session's capabilities", async () => {
    const proof = { at: 1 };
    const gateCaps = { ...hrCaps };
    mocks.requireHrAction.mockResolvedValue({ capabilities: gateCaps, proof });
    expect(await post(fields)).toMatchObject({ kind: "ok", version: 3 });
    expect(mocks.decideManagerStep.mock.calls[0]![0]).toBe(proof);
    expect(mocks.decideManagerStep.mock.calls[0]![1]).toBe(gateCaps);
  });

  it.each([
    ["signed out", 401, "unauthenticated", "signed-out"],
    ["a second factor out of order", 403, "second-factor", "second-factor"],
    ["refused", 403, "forbidden", "forbidden"],
  ])("passes on the session's answer when %s", async (_label, status, error, kind) => {
    mocks.requireHrAction.mockResolvedValue({
      response: NextResponse.json({ error }, { status }),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await post(fields)).toEqual({ kind });
    expect(mocks.decideManagerStep).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("refuses a post from another site before asking for a code", async () => {
    mocks.sameOrigin = false;
    expect(await post(fields)).toEqual({ kind: "forbidden" });
    expect(mocks.requireHrAction).not.toHaveBeenCalled();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
