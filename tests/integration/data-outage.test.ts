import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, openSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { Browser, createTestUser, deleteTestUsers, publicClient, type TestUser } from "./support";

/*
 * Fails closed when MongoDB cannot be reached, through a real application server (Hunter T6b2c 3).
 * This file starts its own server whose MongoDB URL points at a closed local port, rather than
 * stopping the shared container, so it changes nothing other files rely on and may run in any
 * order (Day 3 audit C8). Every answer must come within a bounded time, never hang.
 */

/** A local port nothing listens on: bound, then released. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const answerWithinMs = 6_000;
let server: ChildProcess;
let baseUrl: string;
let logPath: string;
let user: TestUser;

beforeAll(async () => {
  const [appPort, mongoPort] = [await closedPort(), await closedPort()];
  baseUrl = `http://127.0.0.1:${appPort}`;
  logPath = join(mkdtempSync(join(tmpdir(), "hr-outage-")), "server.log");
  const log = openSync(logPath, "a");
  server = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "start",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(appPort),
    ],
    {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        NEXT_TELEMETRY_DISABLED: "1",
        SUPABASE_URL: inject("supabaseUrl"),
        SUPABASE_PUBLISHABLE_KEY: inject("publishableKey"),
        MONGODB_URL: `mongodb://hr-app:unreachable@127.0.0.1:${mongoPort}/?directConnection=true`,
        MONGODB_DATABASE: inject("mongoDatabase"),
      },
      stdio: ["ignore", log, log],
    },
  );
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      if ((await fetch(`${baseUrl}/login`)).status < 500) break;
    } catch {
      // Not accepting connections yet.
    }
    if (Date.now() > deadline) throw new Error("The outage server did not start.");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  user = await createTestUser("employee", "outage");
}, 90_000);

afterAll(async () => {
  server?.kill();
  await deleteTestUsers();
});

/** A browser on the outage server holding a real session for the account. */
async function signedIn(): Promise<Browser> {
  const { data, error } = await publicClient().auth.signInWithPassword({
    email: user.email,
    password: user.password,
  });
  if (error || !data.session) throw new Error(`Could not sign in: ${error?.message}`);
  const browser = new Browser(baseUrl);
  browser.writeSession(data.session as unknown as Record<string, unknown>);
  return browser;
}

async function timed<T>(work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  const result = await work();
  expect(Date.now() - started).toBeLessThan(answerWithinMs);
  return result;
}

describe("with MongoDB unreachable", () => {
  it("sends every page to the unavailable page", async () => {
    const browser = await signedIn();
    for (const path of ["/chat", "/admin/inbox"]) {
      const page = await timed(() => browser.get(path));
      expect(page.status, path).toBe(307);
      expect(page.location, path).toBe("/unavailable");
    }
    expect((await browser.get("/unavailable")).status).toBe(200);
  });

  it("answers the APIs with 503 and no caching", async () => {
    const browser = await signedIn();
    for (const path of ["/api/session", "/api/admin/access"]) {
      const response = await timed(() => browser.get(path));
      expect(response.status, path).toBe(503);
      expect(JSON.parse(response.body), path).toEqual({ error: "unavailable" });
      expect(response.headers.get("cache-control"), path).toBe("private, no-store");
    }
  });

  it("refuses sign-in as unavailable and leaves no session", async () => {
    const browser = new Browser(baseUrl);
    const response = await timed(() =>
      browser.postForm("/auth/login", { email: user.email, password: user.password }),
    );
    expect(response.status).toBe(303);
    expect(response.location).toBe("/login?error=unavailable");
    expect(browser.hasSession()).toBe(false);
  });

  it("writes no connection string to the server log", () => {
    expect(readFileSync(logPath, "utf8")).not.toContain("mongodb://");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
