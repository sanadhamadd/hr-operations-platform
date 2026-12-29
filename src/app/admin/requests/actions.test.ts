import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { FreshProofExpired } from "@/lib/auth/fresh-code";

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
    requireHrAction: vi.fn(),
    revalidatePath: vi.fn(),
    decideHrStep: vi.fn(),
    skipManagerStep: vi.fn(),
    closeRequest: vi.fn(),
  };
});

vi.mock("@/lib/auth/request-origin", () => ({ sameOriginAction: async () => mocks.sameOrigin }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/session", () => ({ requireHrAction: mocks.requireHrAction }));
vi.mock("@/lib/data/access/request-changes", () => ({
  RequestChangeRefused: mocks.RequestChangeRefused,
  requestFreshChanges: { decideHrStep: 300, skipManagerStep: 300, closeRequest: 300 },
  decideHrStep: mocks.decideHrStep,
  skipManagerStep: mocks.skipManagerStep,
  closeRequest: mocks.closeRequest,
}));

const actions = await import("./actions");
const { RequestChangeRefused } = mocks;

/*
 * HR's request actions, in order: the origin, then the session with a fresh code, then exactly the
 * form's listed fields. Each passes the binding as posted, and maps the service's refusals to the
 * results the forms show. The service's own rules (separation, own request, a leaver) are pinned
 * on data in the request service's tests; here they arrive as refusals.
 */

const id = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const caps = { authUserId: "hr-member", isHr: true };
const proof = { authUserId: "hr-member", at: 1 };
const binding = { id, version: "3", stepIndex: "1", stepKind: "hr" };
const managerStep = { id, version: "3", stepIndex: "0", stepKind: "manager" };

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.append(name, value);
  return data;
};

type Name = "decideHrStepAction" | "skipManagerStepAction" | "closeRequestAction";
const call = (name: Name, fields: Record<string, string>) => actions[name](null, form(fields));

const valid: Record<Name, Record<string, string>> = {
  decideHrStepAction: { ...binding, outcome: "approved", note: "" },
  skipManagerStepAction: { ...managerStep, reason: "Their manager has left." },
  closeRequestAction: { ...binding, reason: "Raised twice." },
};
const change: Record<Name, ReturnType<typeof vi.fn>> = {
  decideHrStepAction: mocks.decideHrStep,
  skipManagerStepAction: mocks.skipManagerStep,
  closeRequestAction: mocks.closeRequest,
};
const names = Object.keys(valid) as Name[];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sameOrigin = true;
  mocks.requireHrAction.mockResolvedValue({ capabilities: caps, proof });
  for (const fn of Object.values(change)) fn.mockResolvedValue({ version: 4 });
});

describe("HR's request actions", () => {
  it.each(names)("%s refuses a post from another site before the session", async (name) => {
    mocks.sameOrigin = false;
    expect(await call(name, valid[name])).toEqual({ kind: "forbidden" });
    expect(mocks.requireHrAction).not.toHaveBeenCalled();
    expect(change[name]).not.toHaveBeenCalled();
  });

  it.each(names)(
    "%s asks for a code from the last five minutes, back on the request",
    async (name) => {
      await call(name, valid[name]);
      expect(mocks.requireHrAction).toHaveBeenCalledWith({
        freshWithin: 300,
        returnTo: `/admin/requests/${id}`,
      });
    },
  );

  it.each(names)("%s reads no field past the id when the session refuses", async (name) => {
    mocks.requireHrAction.mockResolvedValue({
      response: NextResponse.json({ error: "forbidden" }, { status: 403 }),
    });
    const data = form(valid[name]);
    const read = vi.spyOn(data, "get");
    const readAll = vi.spyOn(data, "entries");
    expect(await actions[name](null, data)).toEqual({ kind: "forbidden" });
    for (const [field] of read.mock.calls) expect(field).toBe("id");
    expect(readAll).not.toHaveBeenCalled();
    expect(change[name]).not.toHaveBeenCalled();
  });

  it("asks for a fresh code, returning to the request's page", async () => {
    mocks.requireHrAction.mockResolvedValue({
      response: NextResponse.json({ error: "reauthenticate" }, { status: 403 }),
    });
    const result = await call("decideHrStepAction", valid.decideHrStepAction);
    expect(result).toMatchObject({ kind: "reauthenticate" });
    expect(JSON.stringify(result)).toContain(encodeURIComponent(`/admin/requests/${id}`));
  });

  it("returns a bad id to the queue, not to a page made from it", async () => {
    await call("closeRequestAction", { ...valid.closeRequestAction, id: "../people" });
    expect(mocks.requireHrAction.mock.calls[0]![0]).toMatchObject({ returnTo: "/admin/requests" });
  });

  it("passes the proof, the binding exactly and a fresh HTTP request id", async () => {
    const decided = await call("decideHrStepAction", {
      ...binding,
      outcome: "rejected",
      note: "Not covered by the policy.",
    });
    expect(decided).toMatchObject({ kind: "ok", version: 4 });
    const [, , passed, options] = mocks.decideHrStep.mock.calls[0]!;
    expect(mocks.decideHrStep.mock.calls[0]![0]).toBe(proof);
    expect(passed).toEqual({
      requestId: id,
      version: 3,
      stepIndex: 1,
      stepKind: "hr",
      outcome: "rejected",
    });
    expect(options).toEqual({
      note: "Not covered by the policy.",
      requestId: (decided as { requestId: string }).requestId,
    });
    expect(options.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(options.requestId).not.toBe(id);

    await call("skipManagerStepAction", valid.skipManagerStepAction);
    expect(mocks.skipManagerStep.mock.calls[0]![2]).toEqual({
      requestId: id,
      version: 3,
      stepIndex: 0,
      stepKind: "manager",
    });
    expect(mocks.skipManagerStep.mock.calls[0]![3]).toMatchObject({
      reason: "Their manager has left.",
    });

    await call("closeRequestAction", valid.closeRequestAction);
    expect(mocks.closeRequest.mock.calls[0]![2]).toEqual({
      requestId: id,
      version: 3,
      stepIndex: 1,
      stepKind: "hr",
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/admin/requests", "layout");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/requests", "layout");
  });

  it.each([
    ["an unknown field", "decideHrStepAction", { ...valid.decideHrStepAction, role: "hr" }],
    ["a field sent twice", "closeRequestAction", null],
    ["a bad request id", "decideHrStepAction", { ...valid.decideHrStepAction, id: "123" }],
    [
      "a manager step to the HR decision",
      "decideHrStepAction",
      { ...valid.decideHrStepAction, stepKind: "manager" },
    ],
    [
      "the HR step to a skip",
      "skipManagerStepAction",
      { ...valid.skipManagerStepAction, stepKind: "hr" },
    ],
    [
      "a later step to a skip",
      "skipManagerStepAction",
      { ...valid.skipManagerStepAction, stepIndex: "1" },
    ],
    [
      "a step index past the steps",
      "closeRequestAction",
      { ...valid.closeRequestAction, stepIndex: "12" },
    ],
    [
      "an unknown outcome",
      "decideHrStepAction",
      { ...valid.decideHrStepAction, outcome: "skipped" },
    ],
    [
      "a reject with no reason",
      "decideHrStepAction",
      { ...valid.decideHrStepAction, outcome: "rejected" },
    ],
    [
      "a skip with no reason",
      "skipManagerStepAction",
      { ...valid.skipManagerStepAction, reason: " " },
    ],
    ["a close with no reason", "closeRequestAction", { ...binding }],
  ] as const)("refuses %s with no change", async (_label, name, fields) => {
    const data = fields ? form(fields) : form(valid[name]);
    if (!fields) data.append("reason", "Again.");
    expect(await actions[name](null, data)).toMatchObject({ kind: "invalid" });
    expect(change[name]).not.toHaveBeenCalled();
  });

  it("names the note when a reject has no reason, so the field shows it", async () => {
    expect(
      await call("decideHrStepAction", { ...valid.decideHrStepAction, outcome: "rejected" }),
    ).toEqual({ kind: "invalid", field: "note", message: "Give a reason to reject this request." });
  });

  it.each([
    ["changed", { kind: "changed" }],
    ["already_decided", { kind: "already_decided" }],
    ["not_found", { kind: "not_found" }],
    // One's own request, or the HR step for whoever decided or moved on the manager step.
    ["not_authorized", { kind: "forbidden" }],
    ["rate_limited", { kind: "rate_limited" }],
    ["busy", { kind: "busy" }],
    // HR moving on a step for someone who has left, from a page opened before they left.
    ["requester_left", { kind: "requester_left" }],
    ["unavailable", { kind: "unavailable" }],
    ["invalid_input", { kind: "invalid", field: "reason", message: "Too long." }],
  ])("maps the service's %s to a result", async (code, result) => {
    mocks.closeRequest.mockRejectedValue(new RequestChangeRefused(code, "Too long."));
    expect(await call("closeRequestAction", valid.closeRequestAction)).toEqual(result);
  });

  it.each(names)(
    "%s asks for a new code when the code runs out after the session's check",
    async (name) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      mocks.requireHrAction.mockResolvedValueOnce({
        response: NextResponse.json({ error: "reauthenticate" }, { status: 403 }),
      });
      const asked = await call(name, valid[name]);
      change[name]!.mockImplementationOnce(async () => {
        throw new FreshProofExpired(mocks.requireHrAction.mock.calls.at(-1)![0].returnTo);
      });
      const ranOut = await call(name, valid[name]);
      expect(ranOut).toEqual(asked);
      expect(ranOut).toMatchObject({ kind: "reauthenticate" });
      change[name]!.mockRejectedValueOnce(new TypeError("A fresh proof is required."));
      expect(await call(name, valid[name])).toEqual({ kind: "unavailable" });
      warn.mockRestore();
    },
  );

  it("answers unavailable for an unexpected failure, and logs no note", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.decideHrStep.mockRejectedValue(new Error("Approved: Not covered"));
    expect(
      await call("decideHrStepAction", { ...binding, outcome: "approved", note: "Private words" }),
    ).toEqual({ kind: "unavailable" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Private words");
    warn.mockRestore();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
