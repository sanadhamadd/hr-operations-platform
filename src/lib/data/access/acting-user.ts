import "server-only";

import { assertCapabilities, type Capabilities } from "../internal/policy";
import { actingUser, type ActingUser } from "../internal/privileged/people-service";

/**
 * The acting user for the privileged people service, built only from resolved capabilities. This
 * is the one place that calls actingUser(); a scan in policy.test.ts keeps it that way. It lives
 * apart from the policy module so that reads never load the privileged write path.
 *
 * Pages and routes reach an acting user only through here (a scan in policy.test.ts), and an HR
 * member whose second factor is not in order has no capabilities to pass: resolveCapabilities
 * gives them a pending object, which assertCapabilities refuses.
 */
export function actingUserFor(caps: Capabilities): ActingUser {
  assertCapabilities(caps);
  return actingUser({ userId: caps.authUserId });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
