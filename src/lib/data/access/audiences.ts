import "server-only";

import { assertCapabilities, type Capabilities } from "../internal/policy";

/*
 * Who reads what: the one audience rule for FAQs and for everything built from them. A member
 * reads an FAQ when one of its audiences is "all", their own department, or "managers" while they
 * manage. HR members read every FAQ, so the "hr" audience never needs to match anyone. The FAQ
 * module and the search both build their filters from this function, so the two cannot drift.
 */

/** The audiences the viewer reads, or null for HR, who read every audience. */
export function readerAudiences(caps: Capabilities): string[] | null {
  assertCapabilities(caps);
  if (caps.isHr) return null;
  const audiences = ["all", caps.departmentId];
  if (caps.role === "manager") audiences.push("managers");
  return audiences;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
