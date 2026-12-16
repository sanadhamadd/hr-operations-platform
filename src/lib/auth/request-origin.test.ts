import { describe, expect, it, vi } from "vitest";

// A server action's request headers, as the browser sent them.
let sent = new Headers();
vi.mock("next/headers", () => ({ headers: async () => sent }));

import { isSameOriginRequest, sameOriginAction } from "./request-origin";

function post(headers: Record<string, string>) {
  return new Request("http://127.0.0.1:3000/auth/login", { method: "POST", headers });
}

describe("isSameOriginRequest", () => {
  it("accepts a request from the same host", () => {
    expect(
      isSameOriginRequest(post({ origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" })),
    ).toBe(true);
    expect(
      isSameOriginRequest(
        post({
          origin: "http://127.0.0.1:3000",
          host: "127.0.0.1:3000",
          "sec-fetch-site": "same-origin",
        }),
      ),
    ).toBe(true);
  });

  it.each([
    ["another origin", { origin: "https://evil.example", host: "127.0.0.1:3000" }],
    ["another port", { origin: "http://127.0.0.1:4000", host: "127.0.0.1:3000" }],
    ["no origin", { host: "127.0.0.1:3000" }],
    ["an opaque origin", { origin: "null", host: "127.0.0.1:3000" }],
    [
      "a cross-site fetch",
      { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000", "sec-fetch-site": "cross-site" },
    ],
  ])("rejects %s", (_label, headers) => {
    expect(isSameOriginRequest(post(headers))).toBe(false);
  });
});

describe("sameOriginAction", () => {
  it("accepts an action posted from this site, by the same rule as the form routes", async () => {
    sent = new Headers({ origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" });
    expect(await sameOriginAction()).toBe(true);
  });

  it.each([
    ["another origin", { origin: "https://evil.example", host: "127.0.0.1:3000" }],
    ["no origin", { host: "127.0.0.1:3000" }],
    [
      "a cross-site fetch",
      { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000", "sec-fetch-site": "cross-site" },
    ],
  ])("refuses %s", async (_case, headers) => {
    sent = new Headers(headers);
    expect(await sameOriginAction()).toBe(false);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
