/**
 * Whether a membership's role is HR. The viewer's capabilities (`isHr`, and the HR checks around it
 * in the policy module) and the request service's HR check use it, so those two agree. Other
 * places still compare the role to "hr" themselves. It imports nothing, so both the policy module
 * and the privileged services may use it.
 */
export function isHrRole(role: unknown): boolean {
  return role === "hr";
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
