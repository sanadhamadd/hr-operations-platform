import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const updateSession = vi.fn();
vi.mock("@/lib/supabase/proxy", () => ({
  updateSession: (...args: unknown[]) => updateSession(...args),
}));

const { proxy } = await import("./proxy");

const request = (path: string) => new NextRequest(`http://127.0.0.1:3100${path}`);

/** The redirect target as a path, whatever host name the request was normalised to. */
const target = (response: Response) => {
  const location = response.headers.get("location");
  return location ? `${new URL(location).pathname}${new URL(location).search}` : null;
};

describe("the proxy on protected paths", () => {
  beforeEach(() => {
    updateSession.mockReset();
  });

  it("lets a request with a session through", async () => {
    updateSession.mockResolvedValue({ response: NextResponse.next(), userId: "u", outage: false });
    expect((await proxy(request("/chat"))).headers.get("location")).toBeNull();
  });

  it("sends a page without a session to sign in, and answers the API with 401", async () => {
    updateSession.mockResolvedValue({ response: NextResponse.next(), userId: null, outage: false });
    expect(target(await proxy(request("/chat")))).toBe("/login?next=%2Fchat");
    expect((await proxy(request("/api/session"))).status).toBe(401);
  });

  it("never sends anyone to sign in during an Auth outage (A's T6b2b note 1)", async () => {
    updateSession.mockResolvedValue({ response: NextResponse.next(), userId: null, outage: true });
    const page = await proxy(request("/admin/inbox"));
    expect(target(page)).toBe("/unavailable");
    expect(page.headers.get("cache-control")).toBe("private, no-store");

    const api = await proxy(request("/api/admin/access"));
    expect(api.status).toBe(503);
    expect(await api.json()).toEqual({ error: "unavailable" });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
