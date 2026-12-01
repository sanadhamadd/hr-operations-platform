import {
  AuthApiError,
  AuthInvalidJwtError,
  AuthInvalidTokenResponseError,
  AuthRetryableFetchError,
  AuthSessionMissingError,
  AuthUnknownError,
} from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { isNoSession } from "./auth-errors";

describe("isNoSession", () => {
  it.each([
    ["a missing session", new AuthSessionMissingError()],
    ["an invalid or forged token", new AuthInvalidJwtError("Invalid JWT signature")],
    ["a token response without a session", new AuthInvalidTokenResponseError()],
    ["a rejected token (401)", new AuthApiError("invalid JWT", 401, "bad_jwt")],
    ["an unknown user (403)", new AuthApiError("user not found", 403, "user_not_found")],
  ])("reads %s as signed out", (_case, error) => {
    expect(isNoSession(error)).toBe(true);
  });

  it.each([
    ["a network failure", new AuthRetryableFetchError("fetch failed", 0)],
    ["a rate limit (429)", new AuthApiError("slow down", 429, "over_request_rate_limit")],
    ["a server error (503)", new AuthApiError("trouble", 503, "unexpected_failure")],
    // A gateway's non-JSON 502 or 504 reaches the client as an error without a status (Hunter T6b2b L1).
    ["an Auth error with no status", new AuthUnknownError("Bad gateway", new Error("not JSON"))],
    ["an error from outside the Auth client", new TypeError("fetch is not a function")],
    ["nothing at all", undefined],
  ])("reads %s as an outage, not signed out", (_case, error) => {
    expect(isNoSession(error)).toBe(false);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
