import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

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
    decideManagerStep: vi.fn(),
  };
});

vi.mock("@/lib/auth/request-origin", () => ({ sameOriginAction: async () => mocks.sameOrigin }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({ requireEmployeeAccess: mocks.requireEmployeeAccess }));
vi.mock("@/lib/data/access/request-changes", () => ({
  RequestChangeRefused: mocks.RequestChangeRefused,
  decideManagerStep: mocks.decideManagerStep,
}));

const { decideManagerStepAction } = await import("./actions");

/*
 * The manager's decision: the origin, then the session (no code: managers have no second factor),
 * then exactly the listed fields. Whether this member may decide is the service's to say, in its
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
      caps,
      { requestId: id, version: 2, stepIndex: 0, stepKind: "manager", outcome: "approved" },
      { note: "Enjoy the trip.", requestId: (result as { requestId: string }).requestId },
    );
    await post({ ...fields, note: "" });
    expect(mocks.decideManagerStep.mock.calls[1]![2]).toMatchObject({ note: undefined });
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

  it("says only unavailable when the change fails for any other reason", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.decideManagerStep.mockRejectedValue(new Error("connect ECONNREFUSED db.internal"));
    expect(await post(fields)).toEqual({ kind: "unavailable" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("db.internal");
    warn.mockRestore();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
