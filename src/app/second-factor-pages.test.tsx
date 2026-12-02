import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import AccessDeniedPage from "@/app/access-denied/page";
import SetPasswordPage from "@/app/auth/set-password/page";
import { secondFactorMessages } from "@/app/login/messages";

const mocks = vi.hoisted(() => ({ getViewer: vi.fn(), redirect: vi.fn() }));

vi.mock("next/navigation", () => ({
  redirect: mocks.redirect,
  usePathname: () => "/",
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
}));
vi.mock("@/lib/auth/session", () => ({ getViewer: mocks.getViewer }));

/** An HR member signed in with a password whose second factor is in the given state. */
const pendingViewer = (reason: string) => ({
  userId: "00000000-0000-4000-8000-000000000001",
  email: "jordan.lee@example.com",
  membership: null,
  refusal: "second-factor",
  reason,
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

  it("may still choose a password", async () => {
    mocks.getViewer.mockResolvedValue(pendingViewer("challenge"));
    const html = renderToStaticMarkup(
      await SetPasswordPage({ searchParams: Promise.resolve({}) } as never),
    );
    expect(html).toContain('action="/auth/update-password"');
    expect(html).toContain("Signed in as jordan.lee@example.com.");
    expect(mocks.redirect).not.toHaveBeenCalled();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
