import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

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
    authorizeApiRequest: vi.fn(),
    suggestChange: vi.fn(),
  };
});
vi.mock("@/lib/auth/request-origin", () => ({
  sameOriginAction: async () => (mocks.order.push("origin"), mocks.sameOrigin),
}));
vi.mock("@/lib/auth/session", () => ({ authorizeApiRequest: mocks.authorizeApiRequest }));
vi.mock("@/lib/data/access/suggestion-changes", () => ({
  SuggestionRefused: mocks.SuggestionRefused,
  suggestChange: mocks.suggestChange,
}));

const { suggestChangeAction } = await import("./actions");

/*
 * Suggesting a change, in order: the origin, then the session, then the form's three fields. The
 * session answers rather than redirects, so a refusal keeps the member's text on the page; it
 * returns before the form is read or anything is sent. The service's refusals arrive as codes,
 * each answered with one fixed result.
 */

const faqId = "64b7f0c2a1b2c3d4e5f60710";
const capabilities = { authUserId: "member", isHr: false };
const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.append(name, value);
  return data;
};
const call = (fields: Record<string, string> = { faqId, reason: "Out of date.", wording: "" }) =>
  suggestChangeAction(null, form(fields));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sameOrigin = true;
  mocks.order = [];
  mocks.authorizeApiRequest.mockImplementation(async () => {
    mocks.order.push("session");
    return { viewer: { capabilities } };
  });
  mocks.suggestChange.mockResolvedValue({ id: "s1" });
});

describe("suggesting a change to an FAQ", () => {
  it("refuses a post from another site before asking the session or sending anything", async () => {
    mocks.sameOrigin = false;
    expect(await call()).toEqual({ kind: "forbidden" });
    expect(mocks.authorizeApiRequest).not.toHaveBeenCalled();
    expect(mocks.suggestChange).not.toHaveBeenCalled();
  });

  it("asks the session after the origin, then sends the three fields with a request id", async () => {
    expect(await call({ faqId, reason: "Out of date.", wording: "Five days." })).toEqual({
      kind: "sent",
    });
    expect(mocks.order).toEqual(["origin", "session"]);
    expect(mocks.authorizeApiRequest).toHaveBeenCalledWith("employee");
    expect(mocks.suggestChange).toHaveBeenCalledWith(
      capabilities,
      faqId,
      { reason: "Out of date.", wording: "Five days." },
      { requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) },
    );
  });

  it("sends no wording as null, and refuses a form without its FAQ or reason", async () => {
    await call({ faqId, reason: "Out of date." });
    expect(mocks.suggestChange.mock.calls[0]![2]).toEqual({
      reason: "Out of date.",
      wording: null,
    });
    expect(await call({ reason: "x" })).toEqual({ kind: "invalid_input" });
    expect(await call({ faqId })).toEqual({ kind: "invalid_input" });
    expect(mocks.suggestChange).toHaveBeenCalledTimes(1);
  });

  it("answers each refusal with its own result, and HR or a leaver as an FAQ that can't take one", async () => {
    for (const code of [
      "invalid_input",
      "already_waiting",
      "daily_limit",
      "waiting_limit",
      "unavailable",
      "not_found",
    ]) {
      mocks.suggestChange.mockRejectedValueOnce(new mocks.SuggestionRefused(code, "m"));
      expect(await call()).toEqual({ kind: code });
    }
    mocks.suggestChange.mockRejectedValueOnce(new mocks.SuggestionRefused("not_authorized", "m"));
    expect(await call()).toEqual({ kind: "not_found" });
  });

  it.each([
    ["an ended session", 401, "unauthenticated", "signed-out"],
    ["a code the session wants", 403, "second-factor", "second-factor"],
    ["records that can't be read", 503, "unavailable", "unavailable"],
    ["no membership, or a disabled one", 403, "forbidden", "not_found"],
  ])(
    "answers %s without reading the form or sending anything",
    async (_case, status, error, kind) => {
      mocks.authorizeApiRequest.mockResolvedValue({
        response: Response.json({ error }, { status }),
      });
      const data = form({ faqId, reason: "Out of date.", wording: "" });
      const read = vi.spyOn(data, "get");
      expect(await suggestChangeAction(null, data)).toEqual({ kind });
      expect(read).not.toHaveBeenCalled();
      expect(mocks.suggestChange).not.toHaveBeenCalled();
    },
  );

  it("throws any other error rather than answer it", async () => {
    mocks.suggestChange.mockRejectedValueOnce(new Error("boom"));
    await expect(call()).rejects.toThrow("boom");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
