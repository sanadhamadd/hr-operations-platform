import "server-only";

import { formAudiencesFor } from "../internal/audience-match";
import { assertCapabilities, type Capabilities } from "../internal/policy";

/*
 * Who reads what: the one audience rule for FAQs, for everything built from them, and for forms.
 * A member reads an FAQ when one of its audiences is "all", their own department, or "managers"
 * while they manage. HR members read every FAQ, so the "hr" audience never needs to match anyone.
 * The FAQ module and the search both build their filters from readerAudiences, so the two cannot
 * drift.
 *
 * Forms use the same rule without the HR wildcard: only a form's audience may fill it in, so HR
 * match "hr", the one audience the wildcard stands for, and otherwise what any member matches.
 * An FAQ's form link is shown by formAudiences too, so it never points at a form the viewer
 * can't open.
 */

/** The audiences every member matches: everyone, their department, and managers while managing. */
function memberAudiences(caps: Capabilities): string[] {
  const audiences = ["all", caps.departmentId];
  if (caps.role === "manager") audiences.push("managers");
  return audiences;
}

/** The audiences the viewer reads, or null for HR, who read every audience. */
export function readerAudiences(caps: Capabilities): string[] | null {
  assertCapabilities(caps);
  if (caps.isHr) return null;
  return memberAudiences(caps);
}

/** The form audiences the viewer belongs to; HR get "hr" instead of every audience. */
export function formAudiences(caps: Capabilities): string[] {
  assertCapabilities(caps);
  return formAudiencesFor(caps);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
