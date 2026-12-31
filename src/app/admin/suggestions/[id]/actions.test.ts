import { beforeEach, describe, expect, it, vi } from "vitest";

import { FreshProofExpired } from "@/lib/auth/fresh-code";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const mocks = vi.hoisted(() => {
  class SuggestionRefused extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    SuggestionRefused,
    sameOrigin: true,
    order: [] as string[],
    requireHrAction: vi.fn(),
    revalidatePath: vi.fn(),
    rejectSuggestion: vi.fn(),
  };
});

vi.mock("@/lib/auth/request-origin", () => ({
  sameOriginAction: async () => (mocks.order.push("origin"), mocks.sameOrigin),
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/session", () => ({ requireHrAction: mocks.requireHrAction }));
vi.mock("@/lib/data/access/suggestion-changes", () => ({
  SuggestionRefused: mocks.SuggestionRefused,
  freshSuggestionDecision: 300,
  rejectSuggestion: mocks.rejectSuggestion,
}));

const { rejectSuggestionAction } = await import("./actions");

/*
 * Rejecting a suggestion, in order: the origin, then the session with a recent code, then exactly
 * the form's two fields. The wrapper's and the content service's refusals arrive as codes.
 */

const suggestionId = "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";
const caps = { authUserId: "hr-member", isHr: true };
const proof = { authUserId: "hr-member", at: 1 };
const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.append(name, value);
  return data;
};
const valid = { suggestionId, note: "The FAQ already says this." };
const call = (fields: Record<string, string> = valid) => rejectSuggestionAction(null, form(fields));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sameOrigin = true;
  mocks.order = [];
  mocks.requireHrAction.mockImplementation(async () => {
    mocks.order.push("session");
    return { capabilities: caps, proof };
  });
  mocks.rejectSuggestion.mockResolvedValue(undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("rejecting an FAQ suggestion", () => {
  it("refuses a post from another site before asking the session or reading the form", async () => {
    mocks.sameOrigin = false;
    expect(await call()).toEqual({ kind: "forbidden" });
    expect(mocks.requireHrAction).not.toHaveBeenCalled();
    expect(mocks.rejectSuggestion).not.toHaveBeenCalled();
  });

  it("asks for a recent code, returning to the suggestion, and rejects with the note", async () => {
    expect(await call()).toEqual({ kind: "ok" });
    expect(mocks.order).toEqual(["origin", "session"]);
    expect(mocks.requireHrAction).toHaveBeenCalledWith({
      freshWithin: 300,
      returnTo: `/admin/suggestions/${suggestionId}`,
    });
    expect(mocks.rejectSuggestion).toHaveBeenCalledWith(
      proof,
      caps,
      suggestionId,
      "The FAQ already says this.",
      { requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) },
    );
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/admin", "layout");
  });

  it("returns to the inbox, never to a path built from a malformed id", async () => {
    mocks.requireHrAction.mockResolvedValue({
      response: Response.json({ error: "reauthenticate" }, { status: 403 }),
    });
    const result = await call({ ...valid, suggestionId: "../people" });
    expect(mocks.requireHrAction).toHaveBeenCalledWith({
      freshWithin: 300,
      returnTo: "/admin/inbox",
    });
    expect(JSON.stringify(result)).not.toContain("people");
  });

  it("sends a code that isn't recent to the challenge for this page, rejecting nothing", async () => {
    mocks.requireHrAction.mockResolvedValue({
      response: Response.json({ error: "reauthenticate" }, { status: 403 }),
    });
    const result = await call();
    expect(result).toMatchObject({ kind: "reauthenticate" });
    expect((result as { to: string }).to).toContain(
      encodeURIComponent(`/admin/suggestions/${suggestionId}`),
    );
    expect(mocks.rejectSuggestion).not.toHaveBeenCalled();
  });

  it("asks for a new code when it ran out after the session checked it", async () => {
    mocks.rejectSuggestion.mockRejectedValue(
      new FreshProofExpired(`/admin/suggestions/${suggestionId}`),
    );
    expect(await call()).toMatchObject({ kind: "reauthenticate" });
  });

  it("reads exactly its two fields, and a suggestion id alone", async () => {
    expect(await call({ ...valid, extra: "x" })).toMatchObject({ kind: "invalid" });
    expect(await call({ suggestionId })).toMatchObject({ kind: "invalid" });
    expect(await call({ ...valid, suggestionId: "../people" })).toEqual({
      kind: "invalid",
      message: "This is not a suggestion.",
    });
    expect(mocks.rejectSuggestion).not.toHaveBeenCalled();
  });

  it("maps each refusal to what the form says, and reads nothing again for those", async () => {
    const refusal = (code: string, message = "m") =>
      mocks.rejectSuggestion.mockRejectedValueOnce(new mocks.SuggestionRefused(code, message));
    for (const [code, kind] of [
      ["suggestion_decided", "decided"],
      ["suggestion_withdrawn", "withdrawn"],
      ["suggestion_expired", "expired"],
      ["answers_hidden", "answers_hidden"],
      ["not_found", "not_found"],
      ["unavailable", "unavailable"],
      ["not_authorized", "forbidden"],
      ["self_change", "self_change"],
    ]) {
      refusal(code);
      expect(await call(), code).toEqual({ kind });
    }
    refusal("invalid_input", "The note is longer than 1000 characters.");
    expect(await call()).toEqual({
      kind: "invalid",
      message: "The note is longer than 1000 characters.",
    });
    mocks.rejectSuggestion.mockRejectedValueOnce(new Error("boom"));
    expect(await call()).toEqual({ kind: "unavailable" });
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
