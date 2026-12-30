import { readdirSync } from "node:fs";
import { join, sep } from "node:path";

import { describe, expect, it } from "vitest";

import { isProtectedPath } from "./access";
import { safeReturnTo } from "./redirect";

/*
 * Every page of the application either needs a session and may be returned to after a sign-in or
 * a code challenge, or is one of the few public pages below, each with its reason. The protected
 * and returnable lists are written by hand, so this walks every page file under src/app instead,
 * through route groups at any depth: a new page, or a new group of pages, can't be forgotten.
 */

const app = join(process.cwd(), "src", "app");

/** Pages that need no session and are never a return target, each with its reason. */
const publicPages: Readonly<Record<string, string>> = {
  "/": "Portal selection, before anyone signs in.",
  "/login": "The sign-in form itself.",
  "/auth/forgot-password": "Asks for a reset link, without a session.",
  "/auth/reset-password": "Reached from the reset link, before a password is chosen.",
  "/auth/set-password":
    "Checks its own session; a return target only for a recovery session, never by default.",
  "/auth/two-factor": "The code challenge itself: returning to it would chain challenges.",
  "/auth/enrol":
    "Setting up an authenticator checks its own session; HR pages stay shut after it, so it never returns anywhere.",
  "/access-denied": "Shown when access was refused; returning to it would loop.",
  "/unavailable": "Shown when the database or Auth can't be reached, so it needs neither.",
};

/**
 * The route of every page file under src/app: route groups `(name)` add nothing to the path,
 * private `_folders` hold no routes, and a dynamic segment stands for any value.
 */
function pageRoutes(): string[] {
  return readdirSync(app, { recursive: true, encoding: "utf8" })
    .filter((file) => /(^|[\\/])page\.tsx$/.test(file))
    .map((file) => file.split(sep).slice(0, -1))
    .filter((segments) => !segments.some((segment) => segment.startsWith("_")))
    .map(
      (segments) =>
        "/" +
        segments
          .filter((segment) => !/^\(.+\)$/.test(segment))
          .map((segment) => (/^\[.+\]$/.test(segment) ? "some-id" : segment))
          .join("/"),
    )
    .sort();
}

const routes = pageRoutes();

describe("every page", () => {
  it("is found, in groups and at depth, so the checks below can't pass on nothing", () => {
    expect(routes).toEqual(
      expect.arrayContaining(["/", "/requests/some-id", "/admin/people/some-id/edit/details"]),
    );
  });

  it.each(routes.filter((route) => !(route in publicPages)))(
    "%s needs a session and may be returned to after a sign-in or a code",
    (route) => {
      expect(isProtectedPath(route)).toBe(true);
      expect(safeReturnTo(route, "/home")).toBe(route);
    },
  );

  it.each(Object.keys(publicPages))("%s is a real public page, and no return target", (route) => {
    expect(routes).toContain(route);
    expect(isProtectedPath(route)).toBe(false);
    expect(safeReturnTo(route, "/home")).toBe("/home");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
