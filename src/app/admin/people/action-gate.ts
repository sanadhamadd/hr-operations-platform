import "server-only";

import { headers } from "next/headers";
import type { NextResponse } from "next/server";

import { requestPathHeader, safeReturnTo } from "@/lib/auth/redirect";
import { isSameOriginRequest } from "@/lib/auth/request-origin";
import { freshChallengePath } from "@/lib/auth/two-factor";

import type { ActionResult } from "./action-results";

/*
 * The checks every HR people action makes before it reads its form: that the post came from this
 * application, and what to tell the form when the session refuses it.
 */

/**
 * Whether the request posting the action came from this application's own pages, by the same
 * rule as the form routes (isSameOriginRequest): an Origin whose host is this host, and no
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

const objectIdPattern = /^[0-9a-f]{24}$/;

/**
 * The page an action's form sits on, from its id field: the person's page, or the directory when
 * the id is missing or not a record id. Only this field is read before the session check, and
 * nothing is said about it.
 */
export function formPage(form: FormData): string {
  const id = form.get("id");
  const page =
    typeof id === "string" && objectIdPattern.test(id) ? `/admin/people/${id}` : "/admin/people";
  return safeReturnTo(page, "/admin/people");
}

/** The pages below a person's page whose forms post actions with that person's id. */
const personSubpage = /^\/admin\/people\/[0-9a-f]{24}\/(account|status)$/;

/**
 * The page the action was posted from, when it is the account or status page of the person page
 * the form names; otherwise that person page. The path comes from the header the proxy sets on
 * every request (replacing any the browser sent), so a member who confirms with a code returns to
 * the form they were using.
 */
async function postedFrom(page: string): Promise<string> {
  const path = (await headers()).get(requestPathHeader);
  const below =
    path !== null && personSubpage.test(path) ? path.slice(0, path.lastIndexOf("/")) : null;
  return below === page ? path! : page;
}

/**
 * The session's refusal as a form result. The reauthenticate challenge is built here from the
 * form's own page (or the account or status page below it that posted), never taken from the
 * response.
 */
export async function toGateResult(
  response: NextResponse,
  returnTo: string,
): Promise<ActionResult> {
  let error: unknown;
  try {
    error = ((await response.json()) as { error?: unknown }).error;
  } catch {
    error = undefined;
  }
  if (response.status === 401) return { kind: "signed-out" };
  if (response.status === 503) return { kind: "unavailable" };
  if (response.status === 403 && error === "second-factor") return { kind: "second-factor" };
  if (response.status === 403 && error === "reauthenticate") {
    return { kind: "reauthenticate", to: freshChallengePath(await postedFrom(returnTo)) };
  }
  return { kind: "forbidden" };
}

/** One log line for a refused or failed action: its name, the outcome and the request id only. */
export function logAction(action: string, outcome: string, requestId?: string): void {
  console.warn(JSON.stringify({ event: "hr-action", action, outcome, requestId }));
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
