const placeholderOrigin = "http://internal.invalid";

/**
 * Returns `target` when it is a path on this site, and `fallback` otherwise. Used for every
 * redirect whose destination comes from a request, so users cannot be sent to another site.
 */
export function safeRedirectPath<T extends string | null>(
  target: unknown,
  fallback: T,
): string | T {
  if (typeof target !== "string" || !target.startsWith("/") || target.startsWith("//")) {
    return fallback;
  }
  // Browsers treat backslashes like slashes and ignore tabs and newlines in URLs.
  if (/[\\\u0000-\u001f\u007f]/.test(target)) {
    return fallback;
  }

  let url: URL;
  try {
    url = new URL(target, placeholderOrigin);
  } catch {
    return fallback;
  }
  if (url.origin !== placeholderOrigin) {
    return fallback;
  }

  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The request header in which the proxy names the page being opened, as its path alone (no query,
 * so no page link). The proxy sets it on every request it handles, replacing any value the browser
 * sent. Prefetch requests skip the proxy (its matcher), so on those the header is the browser's
 * own and is not read.
 */
export const requestPathHeader = "x-request-path";

/** The application pages a sign-in or a second-factor challenge may return to. */
const returnablePages = [
  "/chat",
  "/forms",
  "/requests",
  "/approvals",
  "/questions",
  "/policies",
  "/faq",
  "/notifications",
  "/admin",
];

/** The password form, a return target only for a recovery session (see safeReturnTo). */
export const setPasswordPath = "/auth/set-password";

/**
 * Where to go after a sign-in or a second-factor challenge: `target` when it is one of the
 * application's own pages (safeRedirectPath, then an allow-list), and `home` otherwise. Auth and API
 * paths, the challenge itself and any target that carries another return target (a nested
 * returnTo or next, encoded or not) fall back to home, so a return target can never chain.
 *
 * The password form is returnable only when the caller has established, from the verified session,
 * that this is a recovery session (`allowSetPassword`); never from anything in the request.
 */
export function safeReturnTo(
  target: unknown,
  home: string,
  { allowSetPassword = false }: { allowSetPassword?: boolean } = {},
): string {
  const path = safeRedirectPath(target, null);
  if (path === null) return home;
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return home;
  }
  if (/(returnto|next)=/i.test(decoded) || decoded !== safeRedirectPath(decoded, null)) return home;
  const { pathname } = new URL(path, placeholderOrigin);
  if (allowSetPassword && pathname === setPasswordPath) return setPasswordPath;
  const returnable = returnablePages.some(
    (page) => pathname === page || pathname.startsWith(`${page}/`),
  );
  return returnable ? path : home;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
