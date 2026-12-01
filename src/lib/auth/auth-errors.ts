import { isAuthError, isAuthRetryableFetchError } from "@supabase/supabase-js";

/**
 * Whether an Auth error means there is no usable session: none was sent, or it was rejected (an
 * invalid, forged or expired token, a 4xx answer). Only an outage is not: a network failure, a
 * rate limit (429) or a server error (5xx), which callers treat as unavailable, never as signed
 * out (Hunter T6b2c L2, A's T6b2b note 1). An error that is not from the Auth client at all is
 * treated as an outage too. The session check and the proxy share this rule; it has no
 * server-only marker, so the proxy can load it.
 */
export function isNoSession(error: unknown): boolean {
  if (!isAuthError(error) || isAuthRetryableFetchError(error)) return false;
  const status = Number(error.status ?? 0);
  return status !== 429 && status < 500;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
