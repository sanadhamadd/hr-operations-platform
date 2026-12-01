import {
  AuthApiError,
  AuthInvalidJwtError,
  AuthRetryableFetchError,
  AuthSessionMissingError,
} from "@supabase/supabase-js";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getClaims = vi.fn();
vi.mock("@supabase/ssr", () => ({ createServerClient: () => ({ auth: { getClaims } }) }));

const { updateSession } = await import("./proxy");

describe("updateSession", () => {
  beforeEach(() => {
    vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:54321");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_example");
    getClaims.mockReset();
  });

  const run = () => updateSession(new NextRequest("http://127.0.0.1:3100/chat"), {});

  it("gives the verified user id", async () => {
    getClaims.mockResolvedValue({ data: { claims: { sub: "u-1" } }, error: null });
    expect(await run()).toMatchObject({ userId: "u-1", outage: false });
  });

  it.each([
    ["no session at all", null],
    ["a missing session", new AuthSessionMissingError()],
    ["a rejected session", new AuthApiError("invalid JWT", 401, "bad_jwt")],
    ["a forged token", new AuthInvalidJwtError("Invalid JWT signature")],
  ])("reads %s as signed out, not an outage", async (_case, error) => {
    getClaims.mockResolvedValue({ data: null, error });
    expect(await run()).toMatchObject({ userId: null, outage: false });
  });

  it.each([
    ["a network failure", new AuthRetryableFetchError("fetch failed", 0)],
    ["a rate limit", new AuthApiError("slow down", 429, "over_request_rate_limit")],
    ["a server error", new AuthApiError("trouble", 503, "unexpected_failure")],
    ["an error from outside the Auth client", new TypeError("fetch is not a function")],
  ])("reads %s as an outage (A's T6b2b note 1)", async (_case, error) => {
    getClaims.mockResolvedValue({ data: null, error });
    expect(await run()).toMatchObject({ userId: null, outage: true });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
