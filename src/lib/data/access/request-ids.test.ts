import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * A request's page is opened by the id in its address. An id that is not a UUID is answered as no
 * request, before any query: it never reaches the database, where it could only miss or fail.
 */

// The access modules are server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

/** Every use of the database in these tests: none is expected. */
const used = vi.hoisted(() => ({ count: 0 }));
vi.mock("../internal/client", () => ({
  getDatabase: () => {
    used.count += 1;
    throw new Error("The database was used.");
  },
}));
// The capabilities check is the policy module's; these tests are about the ids.
vi.mock("../internal/policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../internal/policy")>()),
  assertCapabilities: () => {},
}));

const { requestForDecision } = await import("./approvals");
const { getMyRequest } = await import("./requests");

const viewer = {
  authUserId: "00000000-0000-4000-8000-000000000718",
  personId: "64b7f0c2a1b2c3d4e5f60718",
  role: "hr",
  permissions: [],
  isHr: true,
  managesPeople: true,
  departmentId: "64b7f0c2a1b2c3d4e5f60720",
  locationId: "64b7f0c2a1b2c3d4e5f60721",
  directReportIds: async () => [],
} as never;

const notIds: unknown[] = [
  "not-an-id",
  "../admin",
  "6F1C2A8E-3B4D-4E5F-8A9B-0C1D2E3F4A5B",
  "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5",
  "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b ",
  "",
  null,
  { $ne: null },
];

afterEach(() => {
  used.count = 0;
});

describe("a request id that is not a UUID", () => {
  it.each(notIds)("is no request for HR or a manager, read nowhere (%j)", async (id) => {
    await expect(requestForDecision(viewer, id)).resolves.toBeNull();
    expect(used.count).toBe(0);
  });

  it.each(notIds)("is no request for its requester, read nowhere (%j)", async (id) => {
    await expect(getMyRequest(viewer, id)).resolves.toBeNull();
    expect(used.count).toBe(0);
  });

  it("is told apart from a UUID, which is read (the check above is the id's, not a dead end)", async () => {
    await expect(
      requestForDecision(viewer, "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b"),
    ).rejects.toThrow();
    expect(used.count).toBeGreaterThan(0);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
