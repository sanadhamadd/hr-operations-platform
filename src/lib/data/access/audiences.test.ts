import { describe, expect, it, vi } from "vitest";

import type { Capabilities } from "../internal/policy";
import { formAudiences, readerAudiences } from "./audiences";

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

describe("the form audiences a viewer belongs to", () => {
  it("are everyone's and their department's for an employee", () => {
    expect(formAudiences(viewer("employee"))).toEqual(["all", "d".repeat(24)]);
  });

  it("add the managers' audience for a manager", () => {
    expect(formAudiences(viewer("manager"))).toEqual(["all", "d".repeat(24), "managers"]);
  });

  it("are HR's own audience for HR, never every audience or the managers'", () => {
    expect(formAudiences(viewer("hr"))).toEqual(["all", "d".repeat(24), "hr"]);
  });

  it("match the FAQ audiences for everyone but HR, so a form link shows only where it opens", () => {
    for (const role of ["employee", "manager"] as const) {
      expect(formAudiences(viewer(role))).toEqual(readerAudiences(viewer(role)));
    }
  });

  it("are refused for an object that was not resolved", () => {
    const forged = {
      role: "hr",
      isHr: true,
      departmentId: "d".repeat(24),
    } as never as Capabilities;
    expect(() => formAudiences(forged)).toThrow("Resolved capabilities are required.");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
