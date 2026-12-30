import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import AccessDeniedPage from "@/app/access-denied/page";
import EnrolPage from "@/app/auth/enrol/page";
import SetPasswordPage from "@/app/auth/set-password/page";
import TwoFactorPage from "@/app/auth/two-factor/page";
import { secondFactorMessages } from "@/app/login/messages";
import {
  awaitingMessage,
  EnrolmentForms,
  EnrolmentKey,
  qrUnavailableMessage,
  startMessages,
  verifyMessages,
  VerifyStep,
  withoutPreviousState,
} from "@/components/auth/enrolment-forms";

const mocks = vi.hoisted(() => ({ getViewer: vi.fn(), redirect: vi.fn() }));

vi.mock("next/navigation", () => ({
  redirect: mocks.redirect,
  usePathname: () => "/",
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
}));
vi.mock("server-only", () => ({}));
// In-app links are marked, so a test can tell them from plain links, which load a whole document.
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href} data-in-app="">
      {children}
    </a>
  ),
}));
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

/** The text a reader sees and copies: the markup without its tags (attributes included). */
const textOf = (html: string) => html.replace(/<[^>]*>/g, "");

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
      // "awaiting" is reset-needed with a new authenticator waiting on an operator.
      mocks.getViewer.mockResolvedValue(
        state === "awaiting"
          ? { ...pendingViewer("reset-needed"), awaitingConfirmation: true }
          : pendingViewer(state),
      );
      const html = renderToStaticMarkup(await AccessDeniedPage());
      expect(html).toContain(escaped(message));
      expect(html).not.toContain(`href="/chat"`);
      expect(mocks.redirect).not.toHaveBeenCalled();
    },
  );

  it("gives every state its own sentence, and waiting on an operator one more", () => {
    expect(new Set(Object.values(secondFactorMessages)).size).toBe(4);
  });

  it("tells a member whose new authenticator awaits an operator so, and grants nothing", async () => {
    mocks.getViewer.mockResolvedValue({
      ...pendingViewer("reset-needed"),
      awaitingConfirmation: true,
    });
    const html = renderToStaticMarkup(await AccessDeniedPage());
    expect(html).toContain(escaped(secondFactorMessages.awaiting));
    expect(html).not.toContain(escaped(secondFactorMessages["reset-needed"]));
    expect(html).not.toContain("/auth/enrol");
    expect(html).not.toContain("/auth/two-factor");
    // Only reset-needed changes its wording: a member still to set one up is told to.
    mocks.getViewer.mockResolvedValue({ ...pendingViewer("enrol"), awaitingConfirmation: true });
    expect(renderToStaticMarkup(await AccessDeniedPage())).toContain(
      escaped(secondFactorMessages.enrol),
    );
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

  it("links the setup page from /access-denied for an HR member with no authenticator alone", async () => {
    mocks.getViewer.mockResolvedValue(pendingViewer("enrol", "none"));
    // A plain link: the whole document loads, so the setup page's own policy applies to its QR.
    expect(renderToStaticMarkup(await AccessDeniedPage())).toMatch(/<a href="\/auth\/enrol">/);
    for (const state of ["challenge", "reset-needed"]) {
      mocks.getViewer.mockResolvedValue(pendingViewer(state));
      expect(renderToStaticMarkup(await AccessDeniedPage()), state).not.toContain("/auth/enrol");
    }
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

describe("the authenticator setup page", () => {
  it("asks an HR member with no authenticator for the setup code, showing no key yet", async () => {
    mocks.getViewer.mockResolvedValue(pendingViewer("enrol", "none"));
    const html = renderToStaticMarkup(await EnrolPage());
    expect(html).toContain("Setup code");
    expect(html).toContain('name="code"');
    expect(html).toContain(`autoComplete="off"`);
    expect(html).not.toContain("<img");
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it.each([
    ["challenge", "/auth/two-factor"],
    ["reset-needed", "/access-denied"],
  ])("sends a member in state %s to %s", async (state, path) => {
    mocks.getViewer.mockResolvedValue(pendingViewer(state));
    await expect(EnrolPage()).rejects.toThrow(`redirect ${path}`);
  });

  it("sends a visitor with no session to sign in", async () => {
    mocks.getViewer.mockResolvedValue(null);
    await expect(EnrolPage()).rejects.toThrow("redirect /login");
  });

  it("shows the QR code as an image whose alt text holds no key, and the key as text", () => {
    const secret = "JBSWY3DPEHPK3PXP";
    const html = renderToStaticMarkup(
      <EnrolmentKey qrImage="data:image/svg+xml;base64,PHN2Zy8+" secret={secret} />,
    );
    expect(html).toContain('src="data:image/svg+xml;base64,PHN2Zy8+"');
    const alt = /alt="([^"]*)"/.exec(html)![1]!;
    expect(alt).toMatch(/QR code/);
    expect(alt).not.toContain(secret);
    expect(alt).not.toContain("otpauth");
    expect(html).toContain(`<code class="`);
    expect(textOf(html).match(new RegExp(secret, "g"))).toHaveLength(1);
  });

  it("posts each step with no previous state, so the key never travels back", async () => {
    const action = vi.fn(async () => ({ kind: "wrong" }));
    const form = new FormData();
    form.set("code", "123456");
    const started = { kind: "started", qrImage: "data:image/svg+xml;base64,PHN2Zy8+", secret: "S" };
    await withoutPreviousState(action)(started, form);
    expect(action).toHaveBeenCalledWith(null, form);
  });

  it("posts the code from the app alone from the verify step, never the key", () => {
    const secret = "JBSWY3DPEHPK3PXP";
    const html = renderToStaticMarkup(
      <VerifyStep qrImage="data:image/svg+xml;base64,PHN2Zy8+" secret={secret} verify={vi.fn()} />,
    );
    const fields = html.match(/<(input|textarea|select|button)\b[^>]*>/g) ?? [];
    expect(fields.filter((field) => /name=/.test(field))).toEqual([
      expect.stringContaining('name="code"'),
    ]);
    expect(fields.join("")).not.toContain(secret);
    expect(html).not.toContain('type="hidden"');
  });

  it("says the app is set up and waits on an operator once the verify has raised the session", async () => {
    mocks.getViewer.mockResolvedValue({
      ...pendingViewer("reset-needed"),
      awaitingConfirmation: true,
    });
    const html = renderToStaticMarkup(await EnrolPage());
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(html).toContain("Set up your authenticator");
    expect(html).toContain(escaped(awaitingMessage));
    expect(html).toContain("Sign out");
    // No setup step: the only form is sign-out's, and nothing asks for a code.
    expect(html.match(/<form[^>]*>/g)).toEqual(['<form action="/auth/logout" method="post">']);
    expect(html).not.toContain("<input");
  });

  it("points to the key when the QR code can't be shown", () => {
    const secret = "JBSWY3DPEHPK3PXP";
    const html = renderToStaticMarkup(
      <EnrolmentKey qrImage="data:image/svg+xml;base64,PHN2Zy8+" secret={secret} qrFailed />,
    );
    expect(html).toContain(escaped(qrUnavailableMessage));
    expect(html).not.toContain("<img");
    expect(textOf(html)).toContain(secret);
  });

  it("words a refused app code apart from a refused setup code, and a replaced setup as expired", () => {
    expect(verifyMessages.limited).not.toContain("setup code");
    expect(verifyMessages.limited).not.toBe(startMessages.limited);
    expect(verifyMessages.expired).toMatch(/expired or was replaced/);
  });

  it("lets the app's code be typed with a space, as many apps show it, and six digits only", () => {
    const html = renderToStaticMarkup(
      <VerifyStep qrImage="data:image/svg+xml;base64,PHN2Zy8+" secret="S" verify={vi.fn()} />,
    );
    const input = /<input[^>]*name="code"[^>]*>/.exec(html)![0];
    // Browsers match a pattern whole, with the v flag.
    const pattern = new RegExp(`^(?:${/pattern="([^"]*)"/.exec(input)![1]})$`, "v");
    const maxLength = Number(/maxLength="(\d+)"/i.exec(input)![1]);
    for (const typed of ["123456", "123 456", " 12 34 56 "]) {
      expect(pattern.test(typed), typed).toBe(true);
      expect(typed.length, typed).toBeLessThanOrEqual(maxLength);
    }
    for (const typed of ["12345", "1234567", "12a456", "12-456"]) {
      expect(pattern.test(typed), typed).toBe(false);
    }
  });

  /** The code field and the alert in a form's markup, and whether the field points to it. */
  const fieldAndAlert = (html: string) => {
    const input = /<input[^>]*name="code"[^>]*>/.exec(html)![0];
    const alert = /<p id="([^"]+)"[^>]*role="alert"[^>]*>([^<]*)<\/p>/.exec(html);
    return { input, alertId: alert?.[1], alertText: alert?.[2] };
  };

  it.each([
    [
      "setup code",
      (initial: object | null) =>
        renderToStaticMarkup(
          <EnrolmentForms start={vi.fn()} verify={vi.fn()} initial={initial as never} />,
        ),
      { kind: "refused" },
      startMessages.refused,
    ],
    [
      "app code",
      (initial: object | null) =>
        renderToStaticMarkup(
          <VerifyStep
            qrImage="data:image/svg+xml;base64,PHN2Zy8+"
            secret="S"
            verify={vi.fn()}
            initial={initial as never}
          />,
        ),
      { kind: "wrong" },
      verifyMessages.wrong,
    ],
  ] as const)(
    "ties a refused %s to its field, and marks nothing before",
    (_, render, refused, message) => {
      const before = fieldAndAlert(render(null));
      expect(before.alertId).toBeUndefined();
      expect(before.input).not.toMatch(/aria-invalid|aria-describedby/);

      const after = fieldAndAlert(render(refused));
      expect(after.alertText).toBe(escaped(message));
      expect(after.input).toContain('aria-invalid="true"');
      expect(after.input).toContain(`aria-describedby="${after.alertId}"`);
    },
  );

  it("shows the key in groups of 4, while its text, and so a copy, is the whole key", () => {
    const secret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PX";
    const html = renderToStaticMarkup(
      <EnrolmentKey qrImage="data:image/svg+xml;base64,PHN2Zy8+" secret={secret} />,
    );
    const code = /<code[^>]*>(.*?)<\/code>/.exec(html)![1]!;
    const groups = [...code.matchAll(/<span[^>]*>([^<]*)<\/span>/g)].map((match) => match[1]);
    expect(groups).toEqual(["JBSW", "Y3DP", "EHPK", "3PXP", "JBSW", "Y3DP", "EHPK", "3PX"]);
    // The text content: no character between the groups, so what is selected is the key itself.
    expect(textOf(code)).toBe(secret);
  });

  it("words the wait for an operator the same on the form and on /access-denied", () => {
    expect(awaitingMessage).toBe(secondFactorMessages.awaiting);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
