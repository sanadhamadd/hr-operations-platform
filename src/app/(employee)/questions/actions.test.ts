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
    requireEmployeeAccess: vi.fn(),
    withdrawSuggestion: vi.fn(),
    revalidatePath: vi.fn(),
  };
});
vi.mock("@/lib/auth/request-origin", () => ({ sameOriginAction: async () => mocks.sameOrigin }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/session", () => ({ requireEmployeeAccess: mocks.requireEmployeeAccess }));
vi.mock("@/lib/data/access/suggestion-changes", () => ({
  SuggestionRefused: mocks.SuggestionRefused,
  withdrawSuggestion: mocks.withdrawSuggestion,
}));

const { withdrawSuggestionAction } = await import("./actions");

/* Withdrawing a member's own waiting suggestion: the origin, the session, then the id alone. */

const id = "00000000-0000-4000-8000-000000000001";
const capabilities = { authUserId: "member", isHr: false };
const call = (fields: Record<string, string> = { id }) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.append(name, value);
  return withdrawSuggestionAction(null, data);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sameOrigin = true;
  mocks.requireEmployeeAccess.mockResolvedValue({ capabilities });
  mocks.withdrawSuggestion.mockResolvedValue(undefined);
});

describe("withdrawing a suggestion", () => {
  it("refuses a post from another site before asking the session", async () => {
    mocks.sameOrigin = false;
    expect(await call()).toEqual({ kind: "forbidden" });
    expect(mocks.requireEmployeeAccess).not.toHaveBeenCalled();
    expect(mocks.withdrawSuggestion).not.toHaveBeenCalled();
  });

  it("withdraws by id and reads My questions again", async () => {
    expect(await call()).toEqual({ kind: "withdrawn" });
    expect(mocks.withdrawSuggestion).toHaveBeenCalledWith(capabilities, id, {
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/questions");
  });

  it("says one already decided, withdrawn or expired changed nothing, and shows it as it is", async () => {
    mocks.withdrawSuggestion.mockRejectedValueOnce(new mocks.SuggestionRefused("not_pending", "m"));
    expect(await call()).toEqual({ kind: "not_pending" });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/questions");
  });

  it("answers someone else's, a missing id and an outage without revalidating", async () => {
    mocks.withdrawSuggestion.mockRejectedValueOnce(new mocks.SuggestionRefused("not_found", "m"));
    expect(await call()).toEqual({ kind: "not_found" });
    mocks.withdrawSuggestion.mockRejectedValueOnce(new mocks.SuggestionRefused("unavailable", "m"));
    expect(await call()).toEqual({ kind: "unavailable" });
    expect(await call({})).toEqual({ kind: "not_found" });
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
    mocks.withdrawSuggestion.mockRejectedValueOnce(new Error("boom"));
    await expect(call()).rejects.toThrow("boom");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
