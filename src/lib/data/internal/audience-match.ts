/*
 * The form audience rule over a member's role and department, with no capabilities: the request
 * service reads the member in its own transaction, and the access layer's formAudiences wraps this
 * for a resolved viewer, so the two can't drift. A member matches "all", their own department,
 * "managers" while they manage, and "hr" as an HR member. HR have no wildcard: a form is filled in
 * only by its own audience.
 */

/** The form audiences a member with this role and department belongs to. */
export function formAudiencesFor(member: {
  readonly role: string;
  readonly departmentId: string | null;
}): string[] {
  const audiences = ["all"];
  if (member.departmentId) audiences.push(member.departmentId);
  if (member.role === "manager") audiences.push("managers");
  if (member.role === "hr") audiences.push("hr");
  return audiences;
}

/** Whether a member with these form audiences may use a form with `audiences`. */
export function matchesForm(own: readonly string[], audiences: readonly string[]): boolean {
  return audiences.some((audience) => own.includes(audience));
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
