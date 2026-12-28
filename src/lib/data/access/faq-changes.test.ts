import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const real = vi.hoisted(() => ({ caps: new WeakSet<object>(), proofs: new WeakSet<object>() }));

vi.mock("../internal/policy", () => {
  class DataUnavailable extends Error {}
  return {
    DataUnavailable,
    assertCapabilities(caps: object) {
      if (!real.caps.has(caps)) throw new TypeError("Not capabilities.");
    },
  };
});

vi.mock("@/lib/auth/session", () => ({
  sensitiveChangeFreshSeconds: 300,
  assertFreshProof(proof: { at: number }, _caps: unknown, maxAge: number) {
    if (!real.proofs.has(proof)) throw new TypeError("A fresh proof is required.");
    if (Date.now() / 1000 - proof.at > maxAge) throw new TypeError("The proof is too old.");
  },
}));

vi.mock("./acting-user", () => ({
  actingUserFor: (caps: { authUserId: string }) => ({ authUserId: caps.authUserId }),
}));

const service = vi.hoisted(() => ({
  createFaq: vi.fn(),
  editFaq: vi.fn(),
  restoreFaq: vi.fn(),
  confirmFaq: vi.fn(),
  mergeFaq: vi.fn(),
  splitFaq: vi.fn(),
}));
vi.mock("../internal/privileged/content-service", () => {
  class ContentServiceError extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return { ContentServiceError, contentService: () => service };
});

const changes = await import("./faq-changes");
const { ContentServiceError } = await import("../internal/privileged/content-service");
const { DataUnavailable } = await import("../internal/policy");

const capsFor = (fields: Record<string, unknown>) => {
  const caps = { authUserId: "00000000-0000-4000-8000-0000000000a1", ...fields };
  real.caps.add(caps);
  return caps as never;
};
const hr = () => capsFor({ isHr: true, managesPeople: false });
const employee = () => capsFor({ isHr: false });
const freshProof = (ageSeconds = 0) => {
  const proof = { at: Date.now() / 1000 - ageSeconds };
  real.proofs.add(proof);
  return proof as never;
};

const faqId = "64b7f0c2a1b2c3d4e5f60710";
const otherId = "64b7f0c2a1b2c3d4e5f60711";
const input = {
  question: "How many days of leave?",
  answer: "Twenty-five.",
  audiences: ["all"],
  phrasings: ["leave days"],
  linkedSections: [],
};
const user = { authUserId: "00000000-0000-4000-8000-0000000000a1" };
const requestId = "8d3c1f7e-2b4a-4c6d-9e8f-0a1b2c3d4e5f";

beforeEach(() => {
  for (const fn of Object.values(service)) fn.mockReset().mockResolvedValue({ version: 2 });
});

describe("FAQ changes", () => {
  it("let an HR member with a fresh code create, edit and restore, passing the request id", async () => {
    const caps = hr();
    await changes.createFaq(freshProof(), caps, input, { requestId });
    await changes.editFaq(freshProof(), caps, faqId, 1, input, { reason: "Fix", requestId });
    await changes.restoreFaq(freshProof(), caps, faqId, 2, 1, { reason: "Undo", requestId });
    expect(service.createFaq).toHaveBeenCalledWith(user, input, { requestId });
    expect(service.editFaq).toHaveBeenCalledWith(user, faqId, 1, input, {
      reason: "Fix",
      requestId,
    });
    expect(service.restoreFaq).toHaveBeenCalledWith(user, faqId, 2, 1, {
      reason: "Undo",
      requestId,
    });
  });

  it("pass on no field the caller adds", async () => {
    await changes.createFaq(freshProof(), hr(), { ...input, status: "merged" } as never, {
      requestId,
    });
    await changes.editFaq(
      freshProof(),
      hr(),
      faqId,
      1,
      { ...input, mergedInto: faqId } as never,
      {
        reason: "Fix",
        requestId,
        changedBy: "x",
      } as never,
    );
    expect(service.createFaq.mock.calls[0][1]).toEqual(input);
    expect(service.editFaq.mock.calls[0][3]).toEqual(input);
    expect(service.editFaq.mock.calls[0][4]).toEqual({ reason: "Fix", requestId });
  });

  it("pass a linked form or null on, and leave it out when the caller does", async () => {
    const formId = "64b7f0c2a1b2c3d4e5f60740";
    await changes.createFaq(freshProof(), hr(), { ...input, linkedForm: formId }, { requestId });
    await changes.editFaq(
      freshProof(),
      hr(),
      faqId,
      1,
      { ...input, linkedForm: null },
      {
        reason: "Fix",
        requestId,
      },
    );
    await changes.splitFaq(freshProof(), hr(), faqId, 2, input, { reason: "Split", requestId });
    expect(service.createFaq.mock.calls[0][1]).toEqual({ ...input, linkedForm: formId });
    expect(service.editFaq.mock.calls[0][3]).toEqual({ ...input, linkedForm: null });
    expect(service.splitFaq.mock.calls[0][3]).not.toHaveProperty("linkedForm");
  });

  it("refuse a member who is not HR before calling the service", () => {
    expect(() => changes.createFaq(freshProof(), employee(), input, { requestId })).toThrow(
      changes.FaqChangeRefused,
    );
    expect(() =>
      changes.restoreFaq(freshProof(), employee(), faqId, 2, 1, { reason: "Undo", requestId }),
    ).toThrow(/Only HR/);
    expect(service.createFaq).not.toHaveBeenCalled();
    expect(service.restoreFaq).not.toHaveBeenCalled();
  });

  it("refuse forged capabilities", () => {
    expect(() =>
      changes.createFaq(freshProof(), { isHr: true } as never, input, { requestId }),
    ).toThrow(TypeError);
  });

  it.each([
    ["create", (proof: never) => changes.createFaq(proof, hr(), input, { requestId })],
    [
      "edit",
      (proof: never) => changes.editFaq(proof, hr(), faqId, 1, input, { reason: "Fix", requestId }),
    ],
    [
      "restore",
      (proof: never) => changes.restoreFaq(proof, hr(), faqId, 2, 1, { reason: "Undo", requestId }),
    ],
    [
      "merge",
      (proof: never) =>
        changes.mergeFaq(proof, hr(), faqId, 1, otherId, 1, { reason: "Same", requestId }),
    ],
    [
      "split",
      (proof: never) =>
        changes.splitFaq(proof, hr(), faqId, 1, input, { reason: "Two", requestId }),
    ],
  ])("%s only with a fresh proof no older than five minutes", (_, call) => {
    expect(() => call(freshProof(301))).toThrow(/too old/);
    expect(() => call({ at: Date.now() / 1000 } as never)).toThrow(/fresh proof/);
    for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
  });

  it("allow five minutes for each change", () => {
    expect(changes.freshFaqChanges).toEqual({
      createFaq: 300,
      editFaq: 300,
      restoreFaq: 300,
      confirmFaq: 300,
      mergeFaq: 300,
      splitFaq: 300,
    });
  });

  it("confirm a review with a fresh code, passing the request id, and refuse anyone else", async () => {
    await changes.confirmFaq(freshProof(), hr(), faqId, 2, { requestId });
    expect(service.confirmFaq).toHaveBeenCalledWith(user, faqId, 2, { requestId });
    expect(() => changes.confirmFaq(freshProof(301), hr(), faqId, 2, { requestId })).toThrow(
      /too old/,
    );
    expect(() => changes.confirmFaq(freshProof(), employee(), faqId, 2, { requestId })).toThrow(
      /Only HR/,
    );
    expect(service.confirmFaq).toHaveBeenCalledTimes(1);
  });

  it("merge and split with a fresh code, passing the request id, and refuse anyone else", async () => {
    await changes.mergeFaq(freshProof(), hr(), faqId, 2, otherId, 3, { reason: "Same", requestId });
    expect(service.mergeFaq).toHaveBeenCalledWith(user, faqId, 2, otherId, 3, {
      reason: "Same",
      requestId,
    });
    await changes.splitFaq(freshProof(), hr(), faqId, 2, { ...input, extra: "x" } as never, {
      reason: "Two",
      requestId,
    });
    expect(service.splitFaq).toHaveBeenCalledWith(user, faqId, 2, input, {
      reason: "Two",
      requestId,
    });
    expect(() =>
      changes.mergeFaq(freshProof(), employee(), faqId, 2, otherId, 3, { reason: "x", requestId }),
    ).toThrow(/Only HR/);
    expect(() =>
      changes.splitFaq(freshProof(), employee(), faqId, 2, input, { reason: "x", requestId }),
    ).toThrow(/Only HR/);
    expect(service.mergeFaq).toHaveBeenCalledTimes(1);
    expect(service.splitFaq).toHaveBeenCalledTimes(1);
  });

  it("turn the service's refusals and an unreachable database into their own error", async () => {
    const edit = () =>
      changes.editFaq(freshProof(), hr(), faqId, 1, input, { reason: "Fix", requestId });
    service.editFaq.mockRejectedValueOnce(new ContentServiceError("conflict", "Changed."));
    await expect(edit()).rejects.toMatchObject({ name: "FaqChangeRefused", code: "conflict" });
    service.editFaq.mockRejectedValueOnce(new DataUnavailable());
    await expect(edit()).rejects.toMatchObject({ code: "unavailable" });
    const unexpected = new Error("boom");
    service.editFaq.mockRejectedValueOnce(unexpected);
    await expect(edit()).rejects.toBe(unexpected);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
