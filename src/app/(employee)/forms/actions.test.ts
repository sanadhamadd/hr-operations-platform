import { beforeEach, describe, expect, it, vi } from "vitest";

import { RequestChangeRefused } from "@/lib/data/access/request-changes";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  sameOrigin: true,
  getForm: vi.fn(),
  saveDraft: vi.fn(),
  submitDraft: vi.fn(),
  myDraft: vi.fn(),
  discardDraft: vi.fn(),
  redirect: vi.fn((to: string) => {
    throw new Error(`redirect ${to}`);
  }),
}));

vi.mock("@/lib/auth/request-origin", () => ({ sameOriginAction: async () => mocks.sameOrigin }));
vi.mock("@/lib/auth/session", () => ({
  requireEmployeeAccess: async () => ({ capabilities: { authUserId: "member" } }),
}));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/data/access/forms", () => ({ getForm: mocks.getForm }));
vi.mock("@/lib/data/access/request-changes", () => {
  class RequestChangeRefused extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly problems?: Record<string, string>,
    ) {
      super(message);
    }
  }
  return {
    RequestChangeRefused,
    saveDraft: mocks.saveDraft,
    submitDraft: mocks.submitDraft,
    myDraft: mocks.myDraft,
    discardDraft: mocks.discardDraft,
  };
});

const { saveDraftAction } = await import("./actions");

/*
 * The save-and-submit action answers with the member's own answers as they posted them, once it
 * has read the post, so the form shows them again after React resets it: after a save, after a
 * refused submit and after a refused save alike. It never answers with the submit key.
 */

const formId = "507f1f77bcf86cd799439011";
const versionId = "507f1f77bcf86cd799439012";
const key = "a".repeat(32);

const post = (intent: "save" | "submit", answers: Record<string, string>) => {
  const form = new FormData();
  form.set("slug", "leave");
  form.set("formVersionId", versionId);
  form.set("version", "3");
  form.set("intent", intent);
  for (const [name, value] of Object.entries(answers)) form.set(name, value);
  return form;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sameOrigin = true;
  mocks.getForm.mockResolvedValue({
    formId,
    versionId,
    fields: [{ key: "reason", label: "Reason", type: "text", required: true, maxLength: 200 }],
  });
  // The save that creates a draft returns its key; a later save returns none.
  mocks.saveDraft.mockResolvedValue({ draftId: "d", version: 4, submitKey: key });
  mocks.myDraft.mockResolvedValue({ submitKey: key, version: 4 });
});

describe("the save-and-submit action", () => {
  it("answers a save with the new version and the answers just saved", async () => {
    const result = await saveDraftAction(null, post("save", { "answer.reason": "New words" }));
    expect(result).toEqual({
      kind: "saved",
      draft: { version: 4 },
      halfRanges: [],
      values: { reason: "New words" },
    });
    expect(mocks.saveDraft).toHaveBeenCalledWith(expect.anything(), {
      formId,
      formVersionId: versionId,
      values: { reason: "New words" },
      version: 3,
    });
  });

  it("keeps the typed answers and the saved version when the submit is refused", async () => {
    mocks.submitDraft.mockRejectedValue(
      new RequestChangeRefused("invalid_input", "No.", { reason: "markup" }),
    );
    const result = await saveDraftAction(
      null,
      post("submit", { "answer.reason": "Typed <b>words</b>" }),
    );
    expect(result).toEqual({
      kind: "invalid",
      problems: { reason: "markup" },
      draft: { version: 4 },
      halfRanges: [],
      values: { reason: "Typed <b>words</b>" },
    });
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it("keeps the typed answers when the save itself is refused", async () => {
    mocks.saveDraft.mockRejectedValue(new RequestChangeRefused("conflict", "Changed."));
    expect(await saveDraftAction(null, post("save", { "answer.reason": "Mine" }))).toEqual({
      kind: "conflict",
      values: { reason: "Mine" },
    });
  });

  it("says the answers may not have been saved when the records can't be reached", async () => {
    mocks.saveDraft.mockRejectedValue(new TypeError("Connection lost."));
    for (const intent of ["save", "submit"] as const) {
      expect(await saveDraftAction(null, post(intent, { "answer.reason": "Mine" }))).toEqual({
        kind: "unavailable",
        values: { reason: "Mine" },
      });
    }
    expect(mocks.submitDraft).not.toHaveBeenCalled();
  });

  it("says a submit cut off after its save may have been sent, keeping the saved version", async () => {
    for (const cutOff of [
      () => mocks.submitDraft.mockRejectedValueOnce(new TypeError("Connection lost.")),
      () => mocks.submitDraft.mockRejectedValueOnce(new RequestChangeRefused("unavailable", "No.")),
    ]) {
      cutOff();
      expect(await saveDraftAction(null, post("submit", { "answer.reason": "Mine" }))).toEqual({
        kind: "unconfirmed",
        draft: { version: 4 },
        values: { reason: "Mine" },
      });
    }
    // A submit the service refused outright is still said as such.
    mocks.submitDraft.mockRejectedValueOnce(new RequestChangeRefused("busy", "Busy."));
    expect(await saveDraftAction(null, post("submit", { "answer.reason": "Mine" }))).toEqual({
      kind: "busy",
      draft: { version: 4 },
      values: { reason: "Mine" },
    });
  });

  it("submits a new draft with the key its save returned, reading nothing back", async () => {
    mocks.submitDraft.mockResolvedValue({ requestId: "00000000-0000-4000-8000-000000000002" });
    await expect(
      saveDraftAction(null, post("submit", { "answer.reason": "Done" })),
    ).rejects.toThrow("redirect /requests/00000000-0000-4000-8000-000000000002");
    expect(mocks.myDraft).not.toHaveBeenCalled();
    expect(mocks.submitDraft).toHaveBeenCalledWith(
      expect.anything(),
      { formId, submitKey: key, version: 4 },
      { requestId: expect.any(String) },
    );
  });

  it("submits a saved draft with the key read back on the server, then opens the request", async () => {
    mocks.saveDraft.mockResolvedValue({ draftId: "d", version: 4 });
    mocks.submitDraft.mockResolvedValue({ requestId: "00000000-0000-4000-8000-000000000001" });
    await expect(
      saveDraftAction(null, post("submit", { "answer.reason": "Done" })),
    ).rejects.toThrow("redirect /requests/00000000-0000-4000-8000-000000000001");
    expect(mocks.submitDraft).toHaveBeenCalledWith(
      expect.anything(),
      { formId, submitKey: key, version: 4 },
      { requestId: expect.any(String) },
    );
  });

  it("answers a form it can't open as not found, saving and submitting nothing, whatever ids are posted", async () => {
    // Unknown, retired or another audience's: the form is read from the slug alone.
    mocks.getForm.mockResolvedValue(null);
    for (const intent of ["save", "submit"] as const) {
      const form = post(intent, { "answer.reason": "Words" });
      form.set("formId", formId);
      expect(await saveDraftAction(null, form), intent).toEqual({ kind: "not_found" });
    }
    expect(mocks.getForm).toHaveBeenCalledWith(expect.anything(), "leave");
    expect(mocks.saveDraft).not.toHaveBeenCalled();
    expect(mocks.myDraft).not.toHaveBeenCalled();
    expect(mocks.submitDraft).not.toHaveBeenCalled();
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it("reads nothing for a post from another site", async () => {
    mocks.sameOrigin = false;
    expect(await saveDraftAction(null, post("save", {}))).toEqual({ kind: "forbidden" });
    expect(mocks.getForm).not.toHaveBeenCalled();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
