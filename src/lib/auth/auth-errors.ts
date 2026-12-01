import { isAuthApiError, isAuthSessionMissingError } from "@supabase/supabase-js";

/**
 * Whether an Auth error means there is no session: none was sent, or the Auth server rejected it
 * (400, 401, 403, 404). Anything else is an outage, which callers treat as unavailable, never as
 * signed out: a network failure, a rate limit (429) or a server error (Hunter T6b2c L2, A's T6b2b
 * note 1). The session check and the proxy share this rule; it has no server-only marker, so the
 * proxy can load it.
 */
export function isNoSession(error: unknown): boolean {
  if (isAuthSessionMissingError(error)) return true;
  return isAuthApiError(error) && error.status >= 400 && error.status < 500 && error.status !== 429;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
