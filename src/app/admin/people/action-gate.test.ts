import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { freshChallengePath } from "@/lib/auth/two-factor";

let requestHeaders = new Headers();
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));

const { formPage, toGateResult } = await import("./action-gate");

const id = "64b7f0c2a1b2c3d4e5f60710";
const other = "64b7f0c2a1b2c3d4e5f60711";
const person = `/admin/people/${id}`;
const reauthenticate = () => NextResponse.json({ error: "reauthenticate" }, { status: 403 });
const postedFrom = (path: string | null) => {
  requestHeaders = new Headers(path === null ? {} : { "x-request-path": path });
};

beforeEach(() => postedFrom(null));

describe("a change that needs a newer code", () => {
  it.each(["account", "status"])(
    "returns to the %s page it was posted from, after the code",
    async (page) => {
      postedFrom(`${person}/${page}`);
      expect(await toGateResult(reauthenticate(), person)).toEqual({
        kind: "reauthenticate",
        to: freshChallengePath(`${person}/${page}`),
      });
    },
  );

  it.each([
    ["no request path", null],
    ["another person's page", `/admin/people/${other}/account`],
    ["an edit page", `${person}/edit/details`],
    ["a page below the account page", `${person}/account/x`],
    ["a page outside the people pages", "/admin/inbox"],
    ["a path with a query", `${person}/status?x=1`],
  ])("returns to the person page with %s", async (_case, path) => {
    postedFrom(path);
    expect(await toGateResult(reauthenticate(), person)).toEqual({
      kind: "reauthenticate",
      to: freshChallengePath(person),
    });
  });

  it("returns to the directory when the form names no person", async () => {
    postedFrom(`${person}/account`);
    const form = new FormData();
    form.set("id", "not-an-id");
    expect(formPage(form)).toBe("/admin/people");
    expect(await toGateResult(reauthenticate(), formPage(form))).toEqual({
      kind: "reauthenticate",
      to: freshChallengePath("/admin/people"),
    });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
