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
  createPolicy: vi.fn(),
  saveDraft: vi.fn(),
  publish: vi.fn(),
  discardDraft: vi.fn(),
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

const changes = await import("./policy-changes");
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

const policyId = "64b7f0c2a1b2c3d4e5f60710";
const sections = [{ heading: "Scope", body: "Everyone." }];

beforeEach(() => {
  for (const fn of Object.values(service)) fn.mockReset().mockResolvedValue({ version: 2 });
});

describe("policy changes", () => {
  it("let any HR member create, save and discard, each with one service call", async () => {
    const caps = hr();
    await changes.createPolicy(caps, { slug: "leave", title: "Leave" });
    await changes.savePolicyDraft(caps, policyId, 1, { title: "Leave", sections });
    await changes.discardPolicyDraft(caps, policyId, 2);
    const user = { authUserId: "00000000-0000-4000-8000-0000000000a1" };
    expect(service.createPolicy).toHaveBeenCalledWith(user, { slug: "leave", title: "Leave" }, {});
    expect(service.saveDraft).toHaveBeenCalledWith(
      user,
      policyId,
      1,
      { title: "Leave", sections },
      {},
    );
    expect(service.discardDraft).toHaveBeenCalledWith(user, policyId, 2, {});
  });

  it("pass the action's request id on to the service", async () => {
    const caps = hr();
    const options = { requestId: "5f0c1a2b-3c4d-4e5f-8a6b-7c8d9e0f1a2b" };
    await changes.createPolicy(caps, { slug: "leave", title: "Leave" }, options);
    await changes.savePolicyDraft(caps, policyId, 1, { title: "Leave", sections }, options);
    await changes.publishPolicy(freshProof(), caps, policyId, 2, "First", options);
    await changes.discardPolicyDraft(caps, policyId, 3, options);
    for (const call of [
      service.createPolicy,
      service.saveDraft,
      service.publish,
      service.discardDraft,
    ]) {
      expect(call.mock.calls[0].at(-1)).toEqual(options);
    }
  });

  it("pass on no field the caller adds", async () => {
    await changes.createPolicy(hr(), { slug: "leave", title: "Leave", createdBy: "x" } as never);
    expect(service.createPolicy.mock.calls[0][1]).toEqual({ slug: "leave", title: "Leave" });
  });

  it("refuse a member who is not HR before calling the service", async () => {
    expect(() => changes.createPolicy(employee(), { slug: "leave", title: "Leave" })).toThrow(
      changes.PolicyChangeRefused,
    );
    expect(() => changes.discardPolicyDraft(employee(), policyId, 1)).toThrow(/Only HR/);
    expect(service.createPolicy).not.toHaveBeenCalled();
    expect(service.discardDraft).not.toHaveBeenCalled();
  });

  it("refuse forged capabilities", () => {
    expect(() =>
      changes.createPolicy({ isHr: true } as never, { slug: "leave", title: "Leave" }),
    ).toThrow(TypeError);
  });

  it("publish only with a fresh proof no older than five minutes", async () => {
    const caps = hr();
    await changes.publishPolicy(freshProof(), caps, policyId, 2, "First");
    expect(service.publish).toHaveBeenCalledTimes(1);
    expect(() => changes.publishPolicy(freshProof(301), caps, policyId, 2, "First")).toThrow(
      /too old/,
    );
    expect(() =>
      changes.publishPolicy({ at: Date.now() / 1000 } as never, caps, policyId, 2, "First"),
    ).toThrow(/fresh proof/);
    expect(service.publish).toHaveBeenCalledTimes(1);
    expect(changes.freshPolicyChanges.publishPolicy).toBe(300);
  });

  it("turn the service's refusals and an unreachable database into their own error", async () => {
    service.saveDraft.mockRejectedValueOnce(new ContentServiceError("conflict", "Changed."));
    await expect(
      changes.savePolicyDraft(hr(), policyId, 1, { title: "Leave", sections }),
    ).rejects.toMatchObject({ name: "PolicyChangeRefused", code: "conflict" });
    service.saveDraft.mockRejectedValueOnce(new DataUnavailable());
    await expect(
      changes.savePolicyDraft(hr(), policyId, 1, { title: "Leave", sections }),
    ).rejects.toMatchObject({ code: "unavailable" });
    const unexpected = new Error("boom");
    service.saveDraft.mockRejectedValueOnce(unexpected);
    await expect(
      changes.savePolicyDraft(hr(), policyId, 1, { title: "Leave", sections }),
    ).rejects.toBe(unexpected);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
