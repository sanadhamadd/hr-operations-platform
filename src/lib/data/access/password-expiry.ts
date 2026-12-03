import "server-only";

import type { PasswordExpiry } from "../internal/policy";
import { peopleService } from "../internal/privileged/people-service";

/**
 * Uses up the password expiry an authenticator reset recorded for the signed-in account, before
 * the password changes: true when this request removed it, false when it was gone, had changed
 * or had passed its deadline. `passwordExpiry` is what the session read for this account, so the
 * removal is a compare-and-set against it. Any failure to reach the database is thrown, and the
 * caller refuses the change.
 */
export async function consumePasswordExpiry(
  authUserId: string,
  passwordExpiry: PasswordExpiry,
): Promise<boolean> {
  return peopleService().clearPasswordExpiry(authUserId, passwordExpiry);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
