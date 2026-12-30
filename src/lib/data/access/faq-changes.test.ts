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
  answerGroup: vi.fn(),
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
  class GroupAlreadyResolved extends ContentServiceError {
    constructor() {
      super("conflict", "This question group was already resolved.");
    }
  }
  return { ContentServiceError, GroupAlreadyResolved, contentService: () => service };
});

const changes = await import("./faq-changes");
const { ContentServiceError, GroupAlreadyResolved } =
  await import("../internal/privileged/content-service");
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
const groupId = "3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c";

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

describe("answering a question group", () => {
  it("lets an HR member with a fresh code answer with a new FAQ or an edit, passing only known fields", async () => {
    await changes.answerGroup(
      freshProof(),
      hr(),
      groupId,
      { faq: { ...input, status: "x" } as never },
      {
        requestId,
      },
    );
    await changes.answerGroup(
      freshProof(),
      hr(),
      groupId,
      { faqId, version: 3, faq: input, reason: "Covers it", changedBy: "x" } as never,
      { requestId, extra: 1 } as never,
    );
    expect(service.answerGroup.mock.calls[0]).toEqual([
      user,
      groupId,
      { faq: input },
      { requestId },
    ]);
    expect(service.answerGroup.mock.calls[1]).toEqual([
      user,
      groupId,
      { faqId, version: 3, faq: input, reason: "Covers it" },
      { requestId },
    ]);
  });

  it("refuses a member who is not HR, forged capabilities and a stale code, before the service", () => {
    const answer = (proof: never, caps: never) =>
      changes.answerGroup(proof, caps, groupId, { faq: input }, { requestId });
    expect(() => answer(freshProof(), employee())).toThrow(/Only HR/);
    expect(() => answer(freshProof(), { isHr: true } as never)).toThrow(TypeError);
    expect(() => answer(freshProof(301), hr())).toThrow(/too old/);
    expect(() => answer({ at: Date.now() / 1000 } as never, hr())).toThrow(/fresh proof/);
    expect(changes.freshGroupAnswer).toBe(300);
    expect(service.answerGroup).not.toHaveBeenCalled();
  });

  it.each([
    [0, 0, { told: 0, notTold: 0 }],
    [5, 0, { told: 5, notTold: 0 }],
    [5, 5, { told: 5, notTold: 5 }],
    [0, 5, { told: 0, notTold: 5 }],
    [4, 0, { someNotTold: false }],
    [1, 0, { someNotTold: false }],
    [5, 4, { someNotTold: true }],
    [0, 4, { someNotTold: true }],
    [4, 5, { someNotTold: true }],
  ])(
    "gives %i told and %i not told as %o, never a count of one to four",
    async (told, notTold, reach) => {
      service.answerGroup.mockResolvedValueOnce({ faqId, version: 1, number: 1, told, notTold });
      const done = await changes.answerGroup(
        freshProof(),
        hr(),
        groupId,
        { faq: input },
        { requestId },
      );
      expect(done).toEqual({ faqId, version: 1, number: 1, reach });
    },
  );

  it("tells a group resolved first apart from an FAQ changed meanwhile", async () => {
    const answer = () =>
      changes.answerGroup(freshProof(), hr(), groupId, { faq: input }, { requestId });
    service.answerGroup.mockRejectedValueOnce(new GroupAlreadyResolved());
    await expect(answer()).rejects.toMatchObject({
      name: "FaqChangeRefused",
      code: "group_resolved",
    });
    service.answerGroup.mockRejectedValueOnce(new ContentServiceError("conflict", "Changed."));
    await expect(answer()).rejects.toMatchObject({ code: "conflict" });
    service.answerGroup.mockRejectedValueOnce(new DataUnavailable());
    await expect(answer()).rejects.toMatchObject({ code: "unavailable" });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
