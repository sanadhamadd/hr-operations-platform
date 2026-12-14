import { describe, expect, it, vi } from "vitest";

import type { Capabilities } from "../internal/policy";
import { readerAudiences } from "./audiences";

vi.mock("server-only", () => ({}));

const issued = new WeakSet<object>();
vi.mock("../internal/policy", () => ({
  assertCapabilities: (caps: object) => {
    if (!issued.has(caps)) throw new TypeError("Resolved capabilities are required.");
  },
}));

function viewer(role: "employee" | "manager" | "hr"): Capabilities {
  const caps = { role, isHr: role === "hr", departmentId: "d".repeat(24) } as never as Capabilities;
  issued.add(caps);
  return caps;
}

describe("the audiences a viewer reads", () => {
  it("are everyone's and their department's for an employee", () => {
    expect(readerAudiences(viewer("employee"))).toEqual(["all", "d".repeat(24)]);
  });

  it("add the managers' audience for a manager", () => {
    expect(readerAudiences(viewer("manager"))).toEqual(["all", "d".repeat(24), "managers"]);
  });

  it("are every audience for HR, with no filter at all", () => {
    expect(readerAudiences(viewer("hr"))).toBeNull();
  });

  it("are refused for an object that was not resolved, even one shaped like HR's", () => {
    const forged = {
      role: "hr",
      isHr: true,
      departmentId: "d".repeat(24),
    } as never as Capabilities;
    expect(() => readerAudiences(forged)).toThrow("Resolved capabilities are required.");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
