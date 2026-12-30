import { NextResponse, type NextRequest } from "next/server";

import { enrolPath, isProtectedPath, loginPath, unavailablePath } from "@/lib/auth/access";
import { requestPathHeader } from "@/lib/auth/redirect";
import { updateSession } from "@/lib/supabase/proxy";

/**
 * The Content Security Policy for one response.
 *
 * Scripts run only with this request's nonce. Next.js reads the nonce from the policy on the
 * request and adds it to its own scripts, which only works when the page is rendered for that
 * request (see the root layout). 'strict-dynamic' lets those scripts load the page's chunks.
 * 'unsafe-eval' is needed only by React's development build.
 *
 * Styles keep 'unsafe-inline' and carry no nonce: the built-in not-found and error pages use
 * style attributes, which a nonce cannot allow, and browsers ignore 'unsafe-inline' as soon as a
 * nonce is present in the same directive.
 *
 * Images come from the site alone, except on the authenticator setup page: its QR code is an SVG
 * the action returns, shown as a data: image (never as markup), so that page alone allows data:.
 */
export function contentSecurityPolicy(
  nonce: string,
  isDevelopment: boolean,
  pathname = "",
): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDevelopment ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    pathname === enrolPath ? "img-src 'self' data:" : "img-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/**
 * Refreshes the session on every request, sets this request's Content Security Policy, and sends
 * visitors without a session away from protected paths. This is not the authorization check:
 * pages and API routes verify the user and their membership themselves.
 */
export async function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const { pathname, search } = request.nextUrl;
  const csp = contentSecurityPolicy(nonce, process.env.NODE_ENV === "development", pathname);

  // The page's path alone, for the challenge to return to; set (never appended), so a value the
  // browser sent is replaced, and without the query, so no page link travels with it.
  const { response, userId, outage } = await updateSession(request, {
    "content-security-policy": csp,
    "x-nonce": nonce,
    [requestPathHeader]: request.nextUrl.pathname,
  });
  response.headers.set("Content-Security-Policy", csp);
  // The setup page checks its own session, as the challenge does, but its action's answer holds a
  // new authenticator's secret: neither is ever stored by the browser or a cache.
  if (pathname === enrolPath) response.headers.set("Cache-Control", "private, no-store");

  if (!isProtectedPath(pathname)) return response;

  response.headers.set("Cache-Control", "private, no-store");
  if (userId) return response;

  // An Auth outage is not "signed out": it never sends anyone to sign in again.
  const api = pathname.startsWith("/api/");
  // A redirect after anything but GET or HEAD is a 303, so the browser follows it with a GET and
  // never replays a form submission against /unavailable or /login.
  const redirectStatus = request.method === "GET" || request.method === "HEAD" ? 307 : 303;
  const denied = outage
    ? api
      ? NextResponse.json({ error: "unavailable" }, { status: 503 })
      : NextResponse.redirect(new URL(unavailablePath, request.url), redirectStatus)
    : api
      ? NextResponse.json({ error: "unauthenticated" }, { status: 401 })
      : NextResponse.redirect(
          new URL(
            `${loginPath}?${new URLSearchParams({ next: `${pathname}${search}` })}`,
            request.url,
          ),
          redirectStatus,
        );

  // Keep any cookie changes, such as clearing an invalid session.
  for (const cookie of response.cookies.getAll()) {
    denied.cookies.set(cookie);
  }
  denied.headers.set("Cache-Control", "private, no-store");
  denied.headers.set("Content-Security-Policy", csp);
  return denied;
}

// Prefetches fetch a page's data, not a document, so they need no nonce; as the Next.js CSP guide
// recommends, they skip the proxy. Next.js removes the prefetch header before the proxy runs, so
// only the matcher can tell them apart. Pages and API routes still check access themselves, and
// dynamic responses are private and uncached by default.
export const config = {
  matcher: [
    {
      source:
        "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
