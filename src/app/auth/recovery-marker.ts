import type { NextRequest, NextResponse } from "next/server";

/**
 * Marks a browser that has just opened a password reset link, so that saving the new password
 * ends every session of the account. The local Auth server does not mark a session opened from a
 * reset link with a "recovery" amr method, so the session claims cannot tell, hence this cookie. A
 * forged marker gains nothing: its only effect is the stricter sign-out.
 */
const name = "password_reset";

export function setRecoveryMarker(response: NextResponse): NextResponse {
  response.cookies.set(name, "1", {
    path: "/auth",
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    maxAge: 10 * 60,
  });
  return response;
}

export function clearRecoveryMarker(response: NextResponse): NextResponse {
  response.cookies.set(name, "", { path: "/auth", maxAge: 0 });
  return response;
}

export function hasRecoveryMarker(request: NextRequest): boolean {
  return request.cookies.get(name)?.value === "1";
}
