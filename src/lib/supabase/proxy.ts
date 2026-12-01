import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

import { isNoSession } from "@/lib/auth/auth-errors";

import { authCookieOptions, getSupabaseConfig } from "./config";

/**
 * Refreshes the session for an incoming request and returns the response that carries any
 * updated session cookies, together with the verified user id (or null without a valid session)
 * and whether the Auth server could not answer (an outage), which is not the same as no session.
 * `extraHeaders` are added to the request that rendering receives.
 */
export async function updateSession(request: NextRequest, extraHeaders: Record<string, string>) {
  const { url, publishableKey } = getSupabaseConfig();

  // Copies the request headers at call time, so after a refresh the render receives the new
  // session cookies rather than the ones whose refresh token has already been used.
  const forward = () => {
    const headers = new Headers(request.headers);
    for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
    return NextResponse.next({ request: { headers } });
  };

  let response = forward();

  const supabase = createServerClient(url, publishableKey, {
    cookieOptions: authCookieOptions,
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, headers) {
        for (const { name, value } of cookiesToSet) {
          request.cookies.set(name, value);
        }
        response = forward();
        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }
        for (const [key, value] of Object.entries(headers)) {
          response.headers.set(key, value);
        }
      },
    },
  });

  // Verifies the access token and refreshes an expired session. Do not add code between creating
  // the client and this call.
  const { data, error } = await supabase.auth.getClaims();

  return {
    response,
    userId: data?.claims.sub ?? null,
    outage: Boolean(error) && !isNoSession(error),
  };
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
