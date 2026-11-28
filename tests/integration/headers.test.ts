import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import nextConfig from "../../next.config";

import {
  Browser,
  createTestUser,
  deleteTestUsers,
  expectNoCredentialLeaks,
  signedInBrowser,
  type HttpResult,
} from "./support";

let employeeBrowser: Browser;

beforeAll(async () => {
  employeeBrowser = await signedInBrowser(await createTestUser("employee"));
});

afterAll(async () => {
  expectNoCredentialLeaks();
  await deleteTestUsers();
});

function directives(response: HttpResult): Map<string, string> {
  const policy = response.headers.get("content-security-policy") ?? "";
  return new Map(
    policy
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [name, ...sources] = part.split(/\s+/);
        return [name ?? "", sources.join(" ")] as const;
      }),
  );
}

function expectSecurityHeaders(response: HttpResult): void {
  const csp = directives(response);
  expect(csp.get("frame-ancestors")).toBe("'none'");
  expect(csp.get("default-src")).toBe("'self'");
  expect(csp.get("object-src")).toBe("'none'");
  expect(csp.get("base-uri")).toBe("'self'");
  expect(csp.get("form-action")).toBe("'self'");
  expect(csp.get("script-src")).not.toContain("'unsafe-eval'");
  expect(response.headers.get("content-security-policy")).not.toMatch(/\*|https?:|data:/);

  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  expect(response.headers.get("permissions-policy")).toBe(
    "camera=(), microphone=(), geolocation=()",
  );
  expect(response.headers.get("strict-transport-security")).toBe(
    "max-age=63072000; includeSubDomains",
  );
  expect(response.headers.get("x-powered-by")).toBeNull();
}

describe("security headers on the production build", () => {
  const visitor = new Browser();

  it.each(["/", "/login", "/signup"])("are sent on the public page %s", async (path) => {
    const response = await visitor.get(path);

    expect(response.status).toBe(path === "/signup" ? 404 : 200);
    expectSecurityHeaders(response);
  });

  it("are sent on a protected page for a signed-in user", async () => {
    const response = await employeeBrowser.get("/chat");

    expect(response.status).toBe(200);
    expectSecurityHeaders(response);
  });

  it("are sent on the redirect from a protected page without a session", async () => {
    const response = await visitor.get("/admin/people");

    expect(response.status).toBe(307);
    expectSecurityHeaders(response);
  });

  it("are sent on an API route, both authorized and refused", async () => {
    const allowed = await employeeBrowser.get("/api/session");
    const refused = await visitor.get("/api/session");

    expect(allowed.status).toBe(200);
    expect(refused.status).toBe(401);
    expectSecurityHeaders(allowed);
    expectSecurityHeaders(refused);
  });
});

describe("header configuration outside production", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function configuredHeaders(): Promise<Record<string, string>> {
    const rules = (await nextConfig.headers?.()) ?? [];
    expect(rules).toHaveLength(1);
    expect(rules[0]?.source).toBe("/:path*");
    return Object.fromEntries((rules[0]?.headers ?? []).map(({ key, value }) => [key, value]));
  }

  it("sends no Strict-Transport-Security in development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const headers = await configuredHeaders();

    expect(headers["Strict-Transport-Security"]).toBeUndefined();
    expect(headers["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
  });

  it("allows eval only in development, where React's debugging build needs it", async () => {
    vi.stubEnv("NODE_ENV", "development");
    expect((await configuredHeaders())["Content-Security-Policy"]).toContain("'unsafe-eval'");

    vi.stubEnv("NODE_ENV", "production");
    expect((await configuredHeaders())["Content-Security-Policy"]).not.toContain("'unsafe-eval'");
  });
});
