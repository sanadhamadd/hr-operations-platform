import { headers } from "next/headers";

/**
 * Accepts a state-changing request only when the browser reports that it came from this site.
 * This stops other sites from submitting the sign-in, sign-out and password forms.
 */
export function isSameOriginRequest(request: Request): boolean {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (!origin || !host) return false;

  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin") return false;

  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * Whether the request posting a server action came from this application's own pages, by the
 * same rule as the form routes (isSameOriginRequest): an Origin whose host is this host, and no
 * cross-site Sec-Fetch-Site. A post without an Origin is refused.
 */
export async function sameOriginAction(): Promise<boolean> {
  const sent = await headers();
  const forwarded = new Headers();
  for (const name of ["origin", "host", "sec-fetch-site"]) {
    const value = sent.get(name);
    if (value !== null) forwarded.set(name, value);
  }
  return isSameOriginRequest(new Request("http://action.invalid/", { headers: forwarded }));
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
