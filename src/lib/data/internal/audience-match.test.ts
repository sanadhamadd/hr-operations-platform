import { describe, expect, it } from "vitest";

import { formAudiencesFor, matchesForm } from "./audience-match";

const department = "d".repeat(24);

describe("the form audiences of a member", () => {
  it("are everyone's and their department's for an employee", () => {
    expect(formAudiencesFor({ role: "employee", departmentId: department })).toEqual([
      "all",
      department,
    ]);
  });

  it("add the managers' audience for a manager", () => {
    expect(formAudiencesFor({ role: "manager", departmentId: department })).toEqual([
      "all",
      department,
      "managers",
    ]);
  });

  it("add HR's own audience for HR, never the managers' or a wildcard", () => {
    expect(formAudiencesFor({ role: "hr", departmentId: department })).toEqual([
      "all",
      department,
      "hr",
    ]);
  });

  it("are only everyone's for a member with no department", () => {
    expect(formAudiencesFor({ role: "employee", departmentId: null })).toEqual(["all"]);
  });

  it("treat an unknown role as an employee's", () => {
    expect(formAudiencesFor({ role: "admin", departmentId: department })).toEqual([
      "all",
      department,
    ]);
  });
});

describe("matching a form", () => {
  const hr = formAudiencesFor({ role: "hr", departmentId: department });

  it("matches when any of the form's audiences is the member's", () => {
    expect(matchesForm(hr, ["managers", "hr"])).toBe(true);
    expect(matchesForm(hr, [department])).toBe(true);
  });

  it("refuses HR another department's form and a managers form", () => {
    expect(matchesForm(hr, ["e".repeat(24)])).toBe(false);
    expect(matchesForm(hr, ["managers"])).toBe(false);
  });

  it("refuses a form with no audiences", () => {
    expect(matchesForm(hr, [])).toBe(false);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
