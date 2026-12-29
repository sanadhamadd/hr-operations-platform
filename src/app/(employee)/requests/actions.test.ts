import { beforeEach, describe, expect, it, vi } from "vitest";

import { RequestChangeRefused } from "@/lib/data/access/request-changes";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  sameOrigin: true,
  session: vi.fn(async () => ({ capabilities: { authUserId: "member" } })),
  withdrawRequest: vi.fn(),
  revalidatePath: vi.fn(),
  redirect: vi.fn((to: string) => {
    throw new Error(`redirect ${to}`);
  }),
}));

vi.mock("@/lib/auth/request-origin", () => ({ sameOriginAction: async () => mocks.sameOrigin }));
vi.mock("@/lib/auth/session", () => ({ requireEmployeeAccess: mocks.session }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/data/access/request-changes", () => {
  class RequestChangeRefused extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return { RequestChangeRefused, withdrawRequest: mocks.withdrawRequest };
});

const { withdrawRequestAction } = await import("./actions");

const id = "00000000-0000-4000-8000-000000000001";
const post = (fields: Record<string, string>) => {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return form;
};
const refuse = (code: string) =>
  mocks.withdrawRequest.mockRejectedValueOnce(new RequestChangeRefused(code as never, "No."));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sameOrigin = true;
  mocks.withdrawRequest.mockResolvedValue({ version: 4 });
});

describe("the withdraw action", () => {
  it("withdraws at the version shown, with nothing else from the post, and opens the request", async () => {
    await expect(
      withdrawRequestAction(null, post({ requestId: id, version: "3", note: "Ignore me." })),
    ).rejects.toThrow(`redirect /requests/${id}`);
    expect(mocks.withdrawRequest).toHaveBeenCalledExactlyOnceWith(
      { authUserId: "member" },
      { requestId: id, version: 3 },
      { requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) },
    );
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/requests");
  });

  it("refuses a post from another site before reading the session or the post", async () => {
    mocks.sameOrigin = false;
    expect(await withdrawRequestAction(null, post({ requestId: id, version: "3" }))).toEqual({
      kind: "forbidden",
    });
    expect(mocks.session).not.toHaveBeenCalled();
    expect(mocks.withdrawRequest).not.toHaveBeenCalled();
  });

  it.each([
    [{ version: "3" }, "not_found"],
    [{ requestId: "../admin", version: "3" }, "not_found"],
    [{ requestId: id }, "changed"],
    [{ requestId: id, version: "0" }, "changed"],
    [{ requestId: id, version: "3.5" }, "changed"],
    [{ requestId: id, version: "1e3" }, "changed"],
  ])("answers a malformed post %j as %s without the service", async (fields, kind) => {
    expect(await withdrawRequestAction(null, post(fields as Record<string, string>))).toEqual({
      kind,
    });
    expect(mocks.withdrawRequest).not.toHaveBeenCalled();
  });

  it.each(["changed", "already_decided"])(
    "answers %s apart and reads the request's pages again",
    async (code) => {
      refuse(code);
      expect(await withdrawRequestAction(null, post({ requestId: id, version: "3" }))).toEqual({
        kind: code,
      });
      expect(mocks.revalidatePath.mock.calls).toEqual([[`/requests/${id}`], ["/requests"]]);
      expect(mocks.redirect).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["not_found", "not_found"],
    ["not_authorized", "not_found"],
    ["rate_limited", "rate_limited"],
    ["busy", "busy"],
    ["invalid_input", "unavailable"],
  ])("answers the service's %s as %s, reading nothing again", async (code, kind) => {
    refuse(code);
    expect(await withdrawRequestAction(null, post({ requestId: id, version: "3" }))).toEqual({
      kind,
    });
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("logs only an unexpected error's name, never its message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.withdrawRequest.mockRejectedValueOnce(new TypeError("secret detail"));
    expect(await withdrawRequestAction(null, post({ requestId: id, version: "3" }))).toEqual({
      kind: "unavailable",
    });
    expect(log).toHaveBeenCalledExactlyOnceWith("The withdraw failed: TypeError.");
    log.mockRestore();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
