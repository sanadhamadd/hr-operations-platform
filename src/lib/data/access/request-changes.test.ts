import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const real = vi.hoisted(() => ({ caps: new WeakSet<object>() }));

vi.mock("../internal/policy", () => {
  class DataUnavailable extends Error {}
  return {
    DataUnavailable,
    // As the real one: any failure of the read becomes DataUnavailable.
    async readAccessData<T>(work: () => Promise<T>) {
      try {
        return await work();
      } catch {
        throw new DataUnavailable();
      }
    },
    assertCapabilities(caps: object) {
      if (!real.caps.has(caps)) throw new TypeError("Not capabilities.");
    },
  };
});

const proofs = vi.hoisted(() => new WeakSet<object>());
vi.mock("@/lib/auth/session", () => ({
  sensitiveChangeFreshSeconds: 300,
  assertFreshProof(proof: { at: number }, _caps: unknown, maxAge: number) {
    if (!proofs.has(proof)) throw new TypeError("A fresh proof is required.");
    if (Date.now() / 1000 - proof.at > maxAge) throw new TypeError("The proof is too old.");
  },
}));

vi.mock("./acting-user", () => ({
  actingUserFor: (caps: { authUserId: string }) => ({ authUserId: caps.authUserId }),
}));

const service = vi.hoisted(() => ({
  myDraft: vi.fn(),
  myDrafts: vi.fn(),
  saveDraft: vi.fn(),
  discardDraft: vi.fn(),
  submit: vi.fn(),
  decideManagerStep: vi.fn(),
  decideHrStep: vi.fn(),
  withdraw: vi.fn(),
  skipManagerStep: vi.fn(),
  closeRequest: vi.fn(),
}));
vi.mock("../internal/privileged/request-service", () => {
  class RequestServiceError extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly problems?: Record<string, string>,
    ) {
      super(message);
    }
  }
  return { RequestServiceError, requestService: () => service };
});

// Recording the decider's reading of the answers, which a decision needs first.
const reads = vi.hoisted(() => ({ recordDecisionRead: vi.fn() }));
vi.mock("./approvals", () => reads);

const changes = await import("./request-changes");
const { RequestServiceError } = await import("../internal/privileged/request-service");
const { DataUnavailable } = await import("../internal/policy");

const authUserId = "00000000-0000-4000-8000-0000000000a1";
const user = { authUserId };
const member = () => {
  const caps = { authUserId, role: "employee" };
  real.caps.add(caps);
  return caps as never;
};
const formId = "64b7f0c2a1b2c3d4e5f60710";
const formVersionId = "64b7f0c2a1b2c3d4e5f60711";
const submitKey = "a".repeat(32);

beforeEach(() => {
  for (const fn of Object.values(service)) fn.mockReset().mockResolvedValue(null);
  reads.recordDecisionRead.mockReset().mockResolvedValue({ opening: "recorded" });
});

/*
 * A member's own drafts, through the request service. Any member may call each one: the service
 * decides, in its transaction, which forms they may use and which drafts are theirs. So these
 * tests check that each call passes the acting member and its input through once, refuses forged
 * capabilities before reaching the service, and maps the service's refusals.
 */
describe("request changes", () => {
  it("pass the acting member and the input to the service, once each", async () => {
    const caps = member();
    await changes.myDraft(caps, formId);
    await changes.myDrafts(caps);
    const input = { formId, formVersionId, values: { reason: "Family" }, version: null };
    await changes.saveDraft(caps, input);
    await changes.discardDraft(caps, formId, 3);
    await changes.submitDraft(caps, { formId, submitKey, version: 3 }, { requestId: "r-1" });
    expect(service.myDraft).toHaveBeenCalledExactlyOnceWith(user, formId);
    expect(service.myDrafts).toHaveBeenCalledExactlyOnceWith(user);
    expect(service.saveDraft).toHaveBeenCalledExactlyOnceWith(user, input);
    expect(service.discardDraft).toHaveBeenCalledExactlyOnceWith(user, formId, 3);
    expect(service.submit).toHaveBeenCalledExactlyOnceWith(
      user,
      { formId, submitKey, version: 3 },
      { requestId: "r-1" },
    );
  });

  it("answer what the service answers", async () => {
    const listing = [{ formId, slug: "leave", title: "Leave", version: 2, usable: false }];
    service.myDrafts.mockResolvedValue(listing);
    service.submit.mockResolvedValue({ requestId: "00000000-0000-4000-8000-000000000001" });
    expect(await changes.myDrafts(member())).toBe(listing);
    expect(
      await changes.submitDraft(member(), { formId, submitKey, version: 1 }, { requestId: "r" }),
    ).toEqual({ requestId: "00000000-0000-4000-8000-000000000001" });
  });

  it("refuse forged capabilities before reaching the service", async () => {
    const forged = { authUserId, role: "hr" } as never;
    await expect(changes.myDraft(forged, formId)).rejects.toThrow(TypeError);
    await expect(changes.myDrafts(forged)).rejects.toThrow(TypeError);
    await expect(
      changes.saveDraft(forged, { formId, formVersionId, values: {}, version: null }),
    ).rejects.toThrow(TypeError);
    await expect(changes.discardDraft(forged, formId, 1)).rejects.toThrow(TypeError);
    await expect(
      changes.submitDraft(forged, { formId, submitKey, version: 1 }, { requestId: "r" }),
    ).rejects.toThrow(TypeError);
    for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
  });

  it("pass on the service's refusal with its code and field problems", async () => {
    service.saveDraft.mockRejectedValue(
      new RequestServiceError("invalid_input", "Some answers aren't accepted.", {
        reason: "markup",
      }),
    );
    const refused = await changes
      .saveDraft(member(), { formId, formVersionId, values: {}, version: 1 })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(changes.RequestChangeRefused);
    expect(refused).toMatchObject({ code: "invalid_input", problems: { reason: "markup" } });

    service.submit.mockRejectedValue(new RequestServiceError("form_changed", "The form changed."));
    await expect(
      changes.submitDraft(member(), { formId, submitKey, version: 1 }, { requestId: "r" }),
    ).rejects.toMatchObject({ code: "form_changed" });
  });

  it("report a failed draft read as DataUnavailable, and keep the service's answers refusals", async () => {
    // The service passes a driver error on as it came; a page shows DataUnavailable as unavailable.
    const driver = Object.assign(new Error("Client must be connected"), {
      name: "MongoNotConnectedError",
    });
    service.myDrafts.mockRejectedValue(driver);
    service.myDraft.mockRejectedValue(driver);
    await expect(changes.myDrafts(member())).rejects.toBeInstanceOf(DataUnavailable);
    await expect(changes.myDraft(member(), formId)).rejects.toBeInstanceOf(DataUnavailable);
    // "busy" from a read: the database wasn't reached within the transaction's time limit.
    service.myDrafts.mockRejectedValue(new RequestServiceError("busy", "Try again shortly."));
    service.myDraft.mockRejectedValue(new RequestServiceError("busy", "Try again shortly."));
    await expect(changes.myDrafts(member())).rejects.toBeInstanceOf(DataUnavailable);
    await expect(changes.myDraft(member(), formId)).rejects.toBeInstanceOf(DataUnavailable);
    service.myDraft.mockRejectedValue(new RequestServiceError("invalid_input", "No such form."));
    await expect(changes.myDraft(member(), formId)).rejects.toMatchObject({
      name: "RequestChangeRefused",
      code: "invalid_input",
    });
  });

  it("leave a write's outage a refusal, and pass any other error on, as before", async () => {
    // An outage during a write leaves its result unknown: the writes keep their own answer.
    service.discardDraft.mockRejectedValue(new DataUnavailable());
    await expect(changes.discardDraft(member(), formId, 1)).rejects.toMatchObject({
      name: "RequestChangeRefused",
      code: "unavailable",
    });
    service.discardDraft.mockRejectedValue(new RequestServiceError("busy", "Try again shortly."));
    await expect(changes.discardDraft(member(), formId, 1)).rejects.toMatchObject({
      name: "RequestChangeRefused",
      code: "busy",
    });
    const bug = new RangeError("a bug");
    service.discardDraft.mockRejectedValue(bug);
    await expect(changes.discardDraft(member(), formId, 1)).rejects.toBe(bug);
  });
});

describe("decisions", () => {
  const hrMember = () => {
    const caps = { authUserId, role: "hr", isHr: true };
    real.caps.add(caps);
    return caps as never;
  };
  const manager = () => {
    const caps = { authUserId, role: "manager", isHr: false };
    real.caps.add(caps);
    return caps as never;
  };
  const freshProof = (ageSeconds = 0) => {
    const proof = { at: Date.now() / 1000 - ageSeconds };
    proofs.add(proof);
    return proof as never;
  };
  const binding = {
    requestId: "5f0c1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b",
    version: 2,
    stepIndex: 0,
    stepKind: "manager" as const,
    outcome: "approved" as const,
  };
  const options = { note: "Enjoy the time off.", requestId: "r-1" };

  it("record the reading first, and refuse a decision whose reading can't be recorded", async () => {
    await changes.decideManagerStep(null, manager(), binding, options);
    expect(reads.recordDecisionRead).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      binding.requestId,
      { requestId: options.requestId },
    );
    expect(reads.recordDecisionRead.mock.invocationCallOrder[0]).toBeLessThan(
      service.decideManagerStep.mock.invocationCallOrder[0]!,
    );

    reads.recordDecisionRead.mockResolvedValue({ opening: "hidden" });
    service.decideHrStep.mockClear();
    for (const decide of [
      () => changes.decideManagerStep(null, manager(), binding, options),
      () => changes.decideHrStep(freshProof(), hrMember(), { ...binding, stepKind: "hr" }, options),
    ]) {
      await expect(decide()).rejects.toMatchObject({ code: "answers_hidden" });
    }
    expect(service.decideManagerStep).toHaveBeenCalledTimes(1);
    expect(service.decideHrStep).not.toHaveBeenCalled();

    // One who may not read the request gets nothing recorded here; the service refuses as before.
    reads.recordDecisionRead.mockResolvedValue({ opening: "not_visible" });
    await changes.decideManagerStep(null, manager(), binding, options);
    expect(service.decideManagerStep).toHaveBeenCalledTimes(2);
  });

  it("pass a manager's decision to the service with no code, once, saying none was checked", async () => {
    await changes.decideManagerStep(null, manager(), binding, options);
    expect(service.decideManagerStep).toHaveBeenCalledExactlyOnceWith(user, binding, {
      ...options,
      freshCodeChecked: false,
    });
  });

  it("never lets a caller say a code was checked when none was", async () => {
    // The service asks for a code when the role it reads is HR and this is false, so only the
    // check here may set it: a value passed in is replaced.
    await changes.decideManagerStep(null, manager(), binding, {
      ...options,
      freshCodeChecked: true,
    } as never);
    expect(service.decideManagerStep.mock.calls[0]![2]).toMatchObject({ freshCodeChecked: false });
  });

  it("pass an HR member's decision at the manager step only with a fresh proof", async () => {
    // An HR member who manages the requester decides their manager step: the same five-minute
    // code as at the HR step, so no page or action can reach the service without it.
    for (const proof of [null, { at: Date.now() / 1000 }, freshProof(301)]) {
      await expect(
        changes.decideManagerStep(proof as never, hrMember(), binding, options),
      ).rejects.toThrow(TypeError);
    }
    expect(service.decideManagerStep).not.toHaveBeenCalled();
    await changes.decideManagerStep(freshProof(299), hrMember(), binding, options);
    expect(service.decideManagerStep).toHaveBeenCalledExactlyOnceWith(user, binding, {
      ...options,
      freshCodeChecked: true,
    });
    expect(changes.requestFreshChanges.decideManagerStep).toBe(300);
  });

  it("pass an HR decision only with a fresh proof no older than five minutes", async () => {
    const hrBinding = { ...binding, stepIndex: 1, stepKind: "hr" as const };
    await changes.decideHrStep(freshProof(), hrMember(), hrBinding, options);
    expect(service.decideHrStep).toHaveBeenCalledExactlyOnceWith(user, hrBinding, options);
    await expect(
      changes.decideHrStep(freshProof(301), hrMember(), hrBinding, options),
    ).rejects.toThrow(/too old/);
    await expect(
      changes.decideHrStep({ at: Date.now() / 1000 } as never, hrMember(), hrBinding, options),
    ).rejects.toThrow(/fresh proof/);
    expect(service.decideHrStep).toHaveBeenCalledTimes(1);
    expect(changes.requestFreshChanges.decideHrStep).toBe(300);
  });

  it("refuse a member who is not HR at the HR step, and forged capabilities, before the service", async () => {
    const refusal = await changes
      .decideHrStep(freshProof(), manager(), binding, options)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(changes.RequestChangeRefused);
    expect((refusal as { code: string }).code).toBe("not_authorized");
    await expect(
      changes.decideManagerStep(null, { authUserId } as never, binding, options),
    ).rejects.toThrow(TypeError);
    expect(service.decideHrStep).not.toHaveBeenCalled();
    expect(service.decideManagerStep).not.toHaveBeenCalled();
  });

  it("pass a decision on one's own request as that member, and its refusal back", async () => {
    // The service refuses one's own request; the wrapper must neither swap the actor nor soften
    // the answer, at either step.
    const hrBinding = { ...binding, stepIndex: 1, stepKind: "hr" as const };
    // Each passes its options exactly; the manager step adds only whether a code was checked.
    for (const [call, decide, passed] of [
      [
        service.decideManagerStep,
        () => changes.decideManagerStep(null, manager(), binding, options),
        { ...options, freshCodeChecked: false },
      ],
      [
        service.decideHrStep,
        () => changes.decideHrStep(freshProof(), hrMember(), hrBinding, options),
        options,
      ],
    ] as const) {
      call.mockRejectedValueOnce(
        new RequestServiceError("not_authorized", "Not your own request."),
      );
      const refusal = await decide().catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(changes.RequestChangeRefused);
      expect((refusal as { code: string }).code).toBe("not_authorized");
      expect(call).toHaveBeenCalledExactlyOnceWith(user, expect.anything(), passed);
    }
  });

  it("map the service's decision refusals to the one refusal class", async () => {
    for (const code of ["already_decided", "changed", "not_found"] as const) {
      service.decideManagerStep.mockRejectedValueOnce(new RequestServiceError(code, "No."));
      const refusal = await changes
        .decideManagerStep(null, manager(), binding, options)
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(changes.RequestChangeRefused);
      expect((refusal as { code: string }).code).toBe(code);
    }
    service.decideHrStep.mockRejectedValueOnce(new DataUnavailable());
    const unavailable = await changes
      .decideHrStep(freshProof(), hrMember(), binding, options)
      .catch((error: unknown) => error);
    expect((unavailable as { code: string }).code).toBe("unavailable");
  });
});

describe("endings", () => {
  const capsOf = (role: string) => {
    const caps = { authUserId, role, isHr: role === "hr" };
    real.caps.add(caps);
    return caps as never;
  };
  const freshProof = (ageSeconds = 0) => {
    const proof = { at: Date.now() / 1000 - ageSeconds };
    proofs.add(proof);
    return proof as never;
  };
  const requestId = "5f0c1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b";
  const skip = { requestId, version: 1, stepIndex: 0 as const, stepKind: "manager" as const };
  const close = { requestId, version: 2, stepIndex: 1, stepKind: "hr" as const };
  const reason = { reason: "The requester has left.", requestId: "r-1" };

  it("pass a requester's withdraw to the service with no code, once", async () => {
    await changes.withdrawRequest(
      capsOf("employee"),
      { requestId, version: 1 },
      { requestId: "r-1" },
    );
    expect(service.withdraw).toHaveBeenCalledExactlyOnceWith(
      user,
      { requestId, version: 1 },
      { requestId: "r-1" },
    );
  });

  it("pass a skip and a close only with a fresh proof no older than five minutes", async () => {
    await changes.skipManagerStep(freshProof(), capsOf("hr"), skip, reason);
    await changes.closeRequest(freshProof(), capsOf("hr"), close, reason);
    expect(service.skipManagerStep).toHaveBeenCalledExactlyOnceWith(user, skip, reason);
    expect(service.closeRequest).toHaveBeenCalledExactlyOnceWith(user, close, reason);
    await expect(
      changes.skipManagerStep(freshProof(301), capsOf("hr"), skip, reason),
    ).rejects.toThrow(/too old/);
    await expect(
      changes.closeRequest({ at: Date.now() / 1000 } as never, capsOf("hr"), close, reason),
    ).rejects.toThrow(/fresh proof/);
    expect(service.skipManagerStep).toHaveBeenCalledTimes(1);
    expect(service.closeRequest).toHaveBeenCalledTimes(1);
    expect(changes.requestFreshChanges).toEqual({
      decideManagerStep: 300,
      decideHrStep: 300,
      skipManagerStep: 300,
      closeRequest: 300,
    });
  });

  it("refuse a member who is not HR, and forged capabilities, before the service", async () => {
    for (const work of [
      changes.skipManagerStep(freshProof(), capsOf("manager"), skip, reason),
      changes.closeRequest(freshProof(), capsOf("employee"), close, reason),
    ]) {
      const refusal = await work.catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(changes.RequestChangeRefused);
      expect((refusal as { code: string }).code).toBe("not_authorized");
    }
    await expect(
      changes.withdrawRequest(
        { authUserId } as never,
        { requestId, version: 1 },
        { requestId: "r" },
      ),
    ).rejects.toThrow(TypeError);
    expect(service.skipManagerStep).not.toHaveBeenCalled();
    expect(service.closeRequest).not.toHaveBeenCalled();
    expect(service.withdraw).not.toHaveBeenCalled();
  });

  it("map the service's refusals to the one refusal class", async () => {
    service.withdraw.mockRejectedValueOnce(new RequestServiceError("already_decided", "No."));
    const refusal = await changes
      .withdrawRequest(capsOf("employee"), { requestId, version: 1 }, { requestId: "r" })
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(changes.RequestChangeRefused);
    expect((refusal as { code: string }).code).toBe("already_decided");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
