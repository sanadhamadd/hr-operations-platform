import {
  AuthInvalidJwtError,
  AuthInvalidTokenResponseError,
  isAuthApiError,
  isAuthSessionMissingError,
} from "@supabase/supabase-js";

/**
 * Whether an Auth error means there is no usable session. Only a positive match counts (Hunter
 * T6b2b L1): no session was sent, the token was invalid, forged or expired, or the Auth server
 * answered with a 4xx other than 429. Anything else is an outage, which callers treat as
 * unavailable, never as signed out: a network failure, a rate limit, a 5xx, an Auth error with no
 * status (a gateway's non-JSON 502 or 504), or an error from outside the Auth client.
 *
 * A wrong publishable key is answered 401 and so reads as signed out. That is a configuration
 * error the outage page would hide, so it is left showing as a sign-in prompt on purpose.
 *
 * The session check and the proxy share this rule; it has no server-only marker, so the proxy
 * can load it.
 */
export function isNoSession(error: unknown): boolean {
  if (isAuthSessionMissingError(error)) return true;
  if (error instanceof AuthInvalidJwtError || error instanceof AuthInvalidTokenResponseError) {
    return true;
  }
  return isAuthApiError(error) && error.status >= 400 && error.status < 500 && error.status !== 429;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
