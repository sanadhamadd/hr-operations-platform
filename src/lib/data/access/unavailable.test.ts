import { describe, expect, it, vi } from "vitest";

// The access modules are server-only; outside Next.js the marker package would throw.
vi.mock("server-only", () => ({}));

const { DataUnavailable } = await import("../internal/policy");
const { orUnavailable, unavailable } = await import("./unavailable");

describe("orUnavailable", () => {
  it("gives the read's result as it came, a missing record's null included", async () => {
    const value = { id: "r" };
    expect(await orUnavailable(Promise.resolve(value))).toBe(value);
    expect(await orUnavailable(Promise.resolve(null))).toBeNull();
  });

  it("gives `unavailable`, never null, when the records can't be reached", async () => {
    expect(await orUnavailable(Promise.reject(new DataUnavailable()))).toBe(unavailable);
    expect(await orUnavailable(Promise.reject(new DataUnavailable()), null)).toBeNull();
  });

  it("throws anything else on as it came, so a bug is never shown as an outage", async () => {
    const bug = new TypeError("x is undefined");
    await expect(orUnavailable(Promise.reject(bug))).rejects.toBe(bug);
    await expect(orUnavailable(Promise.reject(bug), null)).rejects.toBe(bug);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
