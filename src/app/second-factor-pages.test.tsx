import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import AccessDeniedPage from "@/app/access-denied/page";
import SetPasswordPage from "@/app/auth/set-password/page";
import TwoFactorPage from "@/app/auth/two-factor/page";
import { secondFactorMessages } from "@/app/login/messages";

const mocks = vi.hoisted(() => ({ getViewer: vi.fn(), redirect: vi.fn() }));

vi.mock("next/navigation", () => ({
  redirect: mocks.redirect,
  usePathname: () => "/",
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/data/internal/policy", () => ({}));
// The real secondFactorStatus, over the viewer each test gives; only the session read is stood in.
vi.mock("@/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/session")>()),
  getViewer: mocks.getViewer,
}));

/** An HR member signed in with a password whose second factor is in the given state. */
const pendingViewer = (reason: string, registryEntry = "trusted") => ({
  userId: "00000000-0000-4000-8000-000000000001",
  email: "jordan.lee@example.com",
  membership: null,
  refusal: "second-factor",
  reason,
  registryEntry,
  assurance: {
    aal: "aal1",
    freshTotpAt: null,
    recovery: false,
    totpFactorIds: ["f0000000-0000-4000-8000-000000000001"],
  },
});

/** React escapes apostrophes and quotes; the sentences are compared as rendered. */
const escaped = (text: string) => text.replace(/'/g, "&#x27;").replace(/"/g, "&quot;");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.redirect.mockImplementation((path: string) => {
    throw new Error(`redirect ${path}`);
  });
});

describe("a pending second factor", () => {
  it.each(Object.entries(secondFactorMessages))(
    "is worded for %s on /access-denied, with no way into the portal",
    async (state, message) => {
      mocks.getViewer.mockResolvedValue(pendingViewer(state));
      const html = renderToStaticMarkup(await AccessDeniedPage());
      expect(html).toContain(escaped(message));
      expect(html).not.toContain(`href="/chat"`);
      expect(mocks.redirect).not.toHaveBeenCalled();
    },
  );

  it("gives every state its own sentence", () => {
    expect(new Set(Object.values(secondFactorMessages)).size).toBe(3);
  });

  const setPassword = () => SetPasswordPage({ searchParams: Promise.resolve({}) } as never);

  it("may choose a password never having enrolled (the invitation's first password)", async () => {
    mocks.getViewer.mockResolvedValue(pendingViewer("enrol", "none"));
    const html = renderToStaticMarkup(await setPassword());
    expect(html).toContain('action="/auth/update-password"');
    expect(html).toContain("Signed in as jordan.lee@example.com.");
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it("may not choose a password at aal1 after an authenticator reset", async () => {
    mocks.getViewer.mockResolvedValue(pendingViewer("enrol", "reset"));
    await expect(setPassword()).rejects.toThrow("redirect /access-denied");
  });

  it("proves a fresh code before choosing a password at aal1", async () => {
    mocks.getViewer.mockResolvedValue(pendingViewer("challenge"));
    await expect(setPassword()).rejects.toThrow(
      "redirect /auth/two-factor?reason=fresh&returnTo=%2Fauth%2Fset-password",
    );
  });

  it("links the challenge from /access-denied for an HR member who must enter the code", async () => {
    mocks.getViewer.mockResolvedValue(pendingViewer("challenge"));
    expect(renderToStaticMarkup(await AccessDeniedPage())).toContain('href="/auth/two-factor"');
    mocks.getViewer.mockResolvedValue(pendingViewer("enrol"));
    expect(renderToStaticMarkup(await AccessDeniedPage())).not.toContain("/auth/two-factor");
  });

  it("may not choose a password while its factors are not trusted", async () => {
    mocks.getViewer.mockResolvedValue(pendingViewer("reset-needed"));
    await expect(setPassword()).rejects.toThrow("redirect /access-denied");
  });
});

describe("the challenge page", () => {
  const page = (params: Record<string, string> = {}) =>
    TwoFactorPage({ searchParams: Promise.resolve(params) });

  it("asks for the code with an empty one-time-code field and the checked return target", async () => {
    mocks.getViewer.mockResolvedValue(pendingViewer("challenge"));
    const html = renderToStaticMarkup(await page({ returnTo: "/admin/people", code: "123456" }));
    expect(html).toContain('action="/auth/two-factor/verify"');
    const codeField = html.match(/<input[^>]*name="code"[^>]*>/)?.[0] ?? "";
    expect(codeField).toMatch(/autocomplete="one-time-code"/i);
    // Nothing a member typed is sent back.
    expect(codeField).not.toContain("value=");
    expect(html).not.toContain("123456");
    expect(html).toContain('name="returnTo" value="/admin/people"');
    expect(html).not.toContain('name="factorId"');
  });

  it("drops a return target outside the application", async () => {
    mocks.getViewer.mockResolvedValue(pendingViewer("challenge"));
    const html = renderToStaticMarkup(await page({ returnTo: "//evil.example" }));
    expect(html).toContain('name="returnTo" value="/admin/inbox"');
  });

  it.each([
    ["code", "That code did not work."],
    ["limited", "Too many codes did not work."],
  ])("words the error %s", async (error, text) => {
    mocks.getViewer.mockResolvedValue(pendingViewer("challenge"));
    expect(renderToStaticMarkup(await page({ error }))).toContain(text);
  });

  it.each(["enrol", "reset-needed"])("sends %s to /access-denied", async (state) => {
    mocks.getViewer.mockResolvedValue(pendingViewer(state));
    await expect(page()).rejects.toThrow("redirect /access-denied");
  });

  it("sends a visitor with no session to sign in", async () => {
    mocks.getViewer.mockResolvedValue(null);
    await expect(page()).rejects.toThrow("redirect /login");
  });

  it("challenges an HR member at aal2 again when sent for a fresh proof", async () => {
    const hr = {
      ...pendingViewer("challenge"),
      refusal: null,
      reason: undefined,
      membership: { role: "hr", status: "active" },
      capabilities: {},
    };
    hr.assurance = { ...hr.assurance, aal: "aal2" };
    mocks.getViewer.mockResolvedValue(hr);
    await expect(page()).rejects.toThrow("redirect /admin/inbox");
    const html = renderToStaticMarkup(await page({ reason: "fresh" }));
    expect(html).toContain('name="reason" value="fresh"');
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
