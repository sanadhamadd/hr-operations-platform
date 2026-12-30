import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const updateSession = vi.fn();
vi.mock("@/lib/supabase/proxy", () => ({
  updateSession: (...args: unknown[]) => updateSession(...args),
}));

const { config, proxy } = await import("./proxy");

const request = (path: string, method = "GET") =>
  new NextRequest(`http://127.0.0.1:3100${path}`, { method });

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

  it("never sends anyone to sign in during an Auth outage", async () => {
    updateSession.mockResolvedValue({ response: NextResponse.next(), userId: null, outage: true });
    const page = await proxy(request("/admin/inbox"));
    expect(target(page)).toBe("/unavailable");
    expect(page.headers.get("cache-control")).toBe("private, no-store");

    const api = await proxy(request("/api/admin/access"));
    expect(api.status).toBe(503);
    expect(await api.json()).toEqual({ error: "unavailable" });
  });
});

describe("the page path the proxy passes on", () => {
  beforeEach(() => {
    updateSession.mockReset();
    updateSession.mockResolvedValue({ response: NextResponse.next(), userId: "u", outage: false });
  });

  it("is the path alone, so a page link in the query never travels with it", async () => {
    await proxy(request("/admin/people/64b7f0c2a1b2c3d4e5f60710/team?after=eyJpZCI6IngifQ"));
    const [, extraHeaders] = updateSession.mock.calls[0]!;
    expect(extraHeaders).toMatchObject({
      "x-request-path": "/admin/people/64b7f0c2a1b2c3d4e5f60710/team",
    });
  });

  it("is set on every request, whatever the browser sent in its place", async () => {
    const forged = new NextRequest("http://127.0.0.1:3100/admin/people", {
      headers: { "x-request-path": "//evil.example" },
    });
    await proxy(forged);
    const [, extraHeaders] = updateSession.mock.calls[0]!;
    expect(extraHeaders).toMatchObject({ "x-request-path": "/admin/people" });
  });
});

describe("the page security policy", () => {
  beforeEach(() => {
    updateSession.mockReset();
    updateSession.mockResolvedValue({ response: NextResponse.next(), userId: "u", outage: false });
  });

  /** One directive of a policy, by name. */
  const directive = (policy: string | null, name: string) =>
    policy
      ?.split("; ")
      .find((part) => part.startsWith(`${name} `))
      ?.slice(name.length + 1);
  /** The policy on the response and the one passed on with the request, which must agree. */
  const policiesFor = async (path: string, method = "GET") => {
    const response = await proxy(request(path, method));
    const passedOn = (updateSession.mock.calls.at(-1)![1] as Record<string, string>)[
      "content-security-policy"
    ];
    return { response, policy: response.headers.get("Content-Security-Policy"), passedOn };
  };

  it("allows data: images on the setup page alone, for its QR code, and stores none of it", async () => {
    for (const method of ["GET", "POST"]) {
      const { response, policy, passedOn } = await policiesFor("/auth/enrol", method);
      expect(directive(policy, "img-src"), method).toBe("'self' data:");
      expect(passedOn, method).toBe(policy);
      expect(response.headers.get("Cache-Control"), method).toBe("private, no-store");
    }
  });

  it.each([
    "/",
    "/login",
    "/auth/two-factor",
    "/auth/two-factor/verify",
    "/auth/set-password",
    "/auth/forgot-password",
    "/auth/reset-password",
    "/auth/update-password",
    "/auth/login",
    "/access-denied",
    "/admin/inbox",
    "/chat",
    "/api/admin/access",
    // Near the setup page, but not it.
    "/auth/enrol/",
    "/auth/enrol/start",
    "/auth/enrolment",
    "/AUTH/ENROL",
    "/admin/auth/enrol",
  ])(
    "leaves images to the site alone on %s, the rest of the policy as on the setup page",
    async (path) => {
      const { policy, passedOn } = await policiesFor(path);
      expect(directive(policy, "img-src")).toBe("'self'");
      expect(passedOn).toBe(policy);
      // Only img-src differs; the nonce differs per request, so it is set aside.
      const { policy: setup } = await policiesFor("/auth/enrol");
      const withoutImages = (value: string | null) =>
        value!
          .split("; ")
          .filter((part) => !part.startsWith("img-src "))
          .join("; ")
          .replace(/'nonce-[^']+'/, "'nonce'");
      expect(withoutImages(policy)).toBe(withoutImages(setup));
    },
  );
});

describe("the proxy's matcher", () => {
  const root = process.cwd();
  /** Every page and layout under src/app that starts from a page access check. */
  function gatedFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return gatedFiles(path);
      if (!/^(page|layout)\.tsx$/.test(entry.name)) return [];
      const source = readFileSync(path, "utf8");
      return /\brequire(Hr|Employee)Access\(/.test(source) ? [path] : [];
    });
  }

  /** The URL path a page answers, with a sample value for each dynamic segment. */
  const routeOf = (file: string) =>
    "/" +
    relative(join(root, "src/app"), file)
      .split(sep)
      .slice(0, -1)
      .filter((segment) => !/^\(.*\)$/.test(segment))
      .map((segment) => (/^\[.*\]$/.test(segment) ? "64b7f0c2a1b2c3d4e5f60710" : segment))
      .join("/");

  it("covers every page that checks access, so each one receives the page path", () => {
    const files = gatedFiles(join(root, "src/app"));
    expect(files.length).toBeGreaterThan(10);
    const sources = config.matcher.map((entry) =>
      typeof entry === "string" ? entry : entry.source,
    );
    for (const file of files) {
      const route = routeOf(file);
      const matched = sources.some((source) => new RegExp(`^${source}$`).test(route));
      expect(matched, route).toBe(true);
    }
  });
});

describe("the proxy's redirect status", () => {
  it.each([
    ["GET", false, 307],
    ["POST", false, 303],
    ["GET", true, 307],
    ["POST", true, 303],
  ] as const)("answers %s with an outage of %s with %s", async (method, outage, status) => {
    updateSession.mockResolvedValue({ response: NextResponse.next(), userId: null, outage });
    expect((await proxy(request("/chat", method))).status).toBe(status);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
