import "server-only";

import type { PasswordExpiry } from "../internal/policy";
import { peopleService } from "../internal/privileged/people-service";

/**
 * Uses up the password expiry an authenticator reset recorded for the signed-in account, before
 * the password changes: true when this request recorded its use, false when it was already used
 * or had passed its deadline. `passwordExpiry` is what the session read for this account; its use
 * record has a unique id, so of two concurrent requests exactly one gets true. Any failure to
 * reach the database is thrown, and the caller refuses the change.
 */
export async function consumePasswordExpiry(
  authUserId: string,
  passwordExpiry: PasswordExpiry,
): Promise<boolean> {
  return peopleService().usePasswordExpiry(authUserId, passwordExpiry.expiresAt);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
