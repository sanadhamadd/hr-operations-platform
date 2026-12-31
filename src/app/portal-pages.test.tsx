import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ChatPage from "@/app/(employee)/chat/page";
import EmployeeLayout from "@/app/(employee)/layout";
import AdminLayout from "@/app/admin/layout";
import AdminIndexPage from "@/app/admin/page";
import QuestionsPage from "@/app/admin/questions/page";
import { adminPortal, employeePortal } from "@/lib/navigation";

const mocks = vi.hoisted(() => ({
  redirect: vi.fn(),
  requireEmployeeAccess: vi.fn(),
  requireHrAccess: vi.fn(),
  unreadCount: vi.fn(),
  openGroupCount: vi.fn(),
}));
// The data layer's outage, which the real orUnavailable checks for; nothing else counts as one.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));

// The chat page passes its actions, which reach the data layer, to the ask box.
vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect, usePathname: () => "/" }));
vi.mock("@/lib/auth/session", () => ({
  requireEmployeeAccess: mocks.requireEmployeeAccess,
  requireHrAccess: mocks.requireHrAccess,
}));
vi.mock("@/lib/data/internal/policy", () => outage);
// The layouts' counts: the bell's in both, and the inbox's in the admin header.
vi.mock("@/lib/data/access/notifications", () => ({ unreadCount: mocks.unreadCount }));
vi.mock("@/lib/data/access/inbox", () => ({
  openGroupCount: mocks.openGroupCount,
  inboxCountCap: 10,
}));

type AsyncPage = () => Promise<ReactElement>;

const employeePages: Record<string, AsyncPage> = {
  "/chat": ChatPage,
};

const adminPages: Record<string, AsyncPage> = {
  "/admin/questions": QuestionsPage,
};

const pagesByHref = { ...employeePages, ...adminPages };
// The People, Policies, FAQ, Forms, My Requests and Requests pages read data, so their own tests beside them
// cover them.
const coveredElsewhere = [
  "/forms",
  "/requests",
  "/admin/people",
  "/admin/policies",
  "/admin/faq",
  "/policies",
  "/faq",
  "/questions",
  "/admin/analytics",
  "/admin/inbox",
  "/admin/requests",
];
const allNavItems = [...employeePortal.navigation, ...adminPortal.navigation];
const navItems = allNavItems.filter((item) => !coveredElsewhere.includes(item.href));
// Pages that only announce what is planned; Chat has its ask box.
const placeholders = navItems.filter((item) => item.href !== "/chat");
const viewer = {
  userId: "00000000-0000-4000-8000-000000000001",
  email: "jordan.lee@example.com",
  membership: { role: "hr", status: "active" },
};

// Stands in for the redirect that the real guard throws when access is denied.
class AccessDenied extends Error {}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireEmployeeAccess.mockResolvedValue(viewer);
  mocks.requireHrAccess.mockResolvedValue(viewer);
  mocks.unreadCount.mockResolvedValue({ unread: 0 });
  mocks.openGroupCount.mockResolvedValue({ count: 0, more: false });
});

describe("portal pages", () => {
  it("covers every navigation destination", () => {
    expect([...Object.keys(pagesByHref), ...coveredElsewhere].sort()).toEqual(
      allNavItems.map((item) => item.href).sort(),
    );
  });

  it("covers every page file in the protected route folders", () => {
    const pageFiles = [
      ...findPageFiles(join(process.cwd(), "src/app/(employee)")),
      ...findPageFiles(join(process.cwd(), "src/app/admin")),
    ].map((path) => relative(join(process.cwd(), "src/app"), path));

    expect(pageFiles.sort()).toEqual(
      [
        "(employee)/chat/page.tsx",
        "(employee)/forms/page.tsx",
        "(employee)/forms/[slug]/page.tsx",
        "(employee)/requests/page.tsx",
        "(employee)/requests/[id]/page.tsx",
        "(employee)/approvals/page.tsx",
        "(employee)/approvals/[id]/page.tsx",
        "(employee)/questions/page.tsx",
        "(employee)/policies/page.tsx",
        "(employee)/policies/[slug]/page.tsx",
        "(employee)/faq/page.tsx",
        "(employee)/faq/[id]/page.tsx",
        "(employee)/notifications/page.tsx",
        "admin/analytics/page.tsx",
        "admin/faq/page.tsx",
        "admin/faq/new/page.tsx",
        "admin/faq/[id]/page.tsx",
        "admin/faq/[id]/history/page.tsx",
        "admin/faq/[id]/merge/page.tsx",
        "admin/faq/[id]/split/page.tsx",
        "admin/inbox/page.tsx",
        "admin/page.tsx",
        "admin/people/page.tsx",
        "admin/people/[id]/page.tsx",
        "admin/people/[id]/account/page.tsx",
        "admin/people/[id]/status/page.tsx",
        "admin/people/[id]/edit/details/page.tsx",
        "admin/people/[id]/edit/leave/page.tsx",
        "admin/people/[id]/edit/organisation/page.tsx",
        "admin/people/new/page.tsx",
        "admin/people/[id]/history/page.tsx",
        "admin/people/[id]/team/page.tsx",
        "admin/policies/page.tsx",
        "admin/policies/new/page.tsx",
        "admin/policies/[id]/page.tsx",
        "admin/policies/[id]/history/page.tsx",
        "admin/policies/[id]/history/[number]/page.tsx",
        "admin/questions/page.tsx",
        "admin/questions/[id]/answer/page.tsx",
        "admin/requests/page.tsx",
        "admin/requests/[id]/page.tsx",
        "admin/suggestions/[id]/page.tsx",
      ].sort(),
    );
  });

  it.each(navItems)(
    "$label has one heading matching its navigation label",
    async ({ href, label }) => {
      const html = renderToStaticMarkup(await pagesByHref[href]());

      expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
      expect(html).toContain(`>${label}</h1>`);
    },
  );

  it("shows the ask box on Chat, which is built", async () => {
    const html = renderToStaticMarkup(await ChatPage());

    expect(html).toMatch(/<textarea[^>]*name="question"/);
    expect(html).not.toContain("Not available yet");
  });

  it.each(placeholders)("$label is clearly marked as not yet available", async ({ href }) => {
    const html = renderToStaticMarkup(await pagesByHref[href]());

    expect(html).toContain("Not available yet");
    expect(html).toMatch(/<section [^>]*aria-labelledby="([^"]+)"[\s\S]*<h2 [^>]*id="\1"/);
    expect(html.match(/<li>/g)?.length).toBeGreaterThan(0);
  });

  it("redirects /admin to the HR Inbox after checking HR access", async () => {
    await AdminIndexPage();

    expect(mocks.requireHrAccess).toHaveBeenCalledOnce();
    expect(mocks.redirect).toHaveBeenCalledWith("/admin/inbox");
  });
});

describe("page access checks", () => {
  it.each(Object.entries(employeePages))(
    "%s requires employee portal access",
    async (_href, Page) => {
      await Page();

      expect(mocks.requireEmployeeAccess).toHaveBeenCalledOnce();
      expect(mocks.requireHrAccess).not.toHaveBeenCalled();
    },
  );

  it.each(Object.entries(adminPages))("%s requires HR access", async (_href, Page) => {
    await Page();

    expect(mocks.requireHrAccess).toHaveBeenCalledOnce();
    expect(mocks.requireEmployeeAccess).not.toHaveBeenCalled();
  });

  it.each(Object.entries(employeePages))(
    "%s renders nothing when access is denied",
    async (_href, Page) => {
      mocks.requireEmployeeAccess.mockRejectedValue(new AccessDenied());

      await expect(Page()).rejects.toBeInstanceOf(AccessDenied);
    },
  );

  it.each(Object.entries(adminPages))(
    "%s renders nothing when HR access is denied",
    async (_href, Page) => {
      mocks.requireHrAccess.mockRejectedValue(new AccessDenied());

      await expect(Page()).rejects.toBeInstanceOf(AccessDenied);
    },
  );

  it("does not redirect /admin when HR access is denied", async () => {
    mocks.requireHrAccess.mockRejectedValue(new AccessDenied());

    await expect(AdminIndexPage()).rejects.toBeInstanceOf(AccessDenied);
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it("checks access in both portal layouts and shows the signed-in user", async () => {
    const employeeHtml = renderToStaticMarkup(await EmployeeLayout({ children: null } as never));
    const adminHtml = renderToStaticMarkup(await AdminLayout({ children: null } as never));

    expect(mocks.requireEmployeeAccess).toHaveBeenCalledOnce();
    expect(mocks.requireHrAccess).toHaveBeenCalledOnce();
    expect(employeeHtml).toContain(viewer.email);
    expect(adminHtml).toContain(viewer.email);
  });

  it("checks HR access in the HR layout before rendering", async () => {
    mocks.requireHrAccess.mockRejectedValue(new AccessDenied());

    await expect(AdminLayout({ children: null } as never)).rejects.toBeInstanceOf(AccessDenied);
  });
});

describe("the header's notice bell and inbox link", () => {
  const employeeHeader = async () =>
    renderToStaticMarkup(await EmployeeLayout({ children: <p>Page</p> } as never));
  const adminHeader = async () =>
    renderToStaticMarkup(await AdminLayout({ children: <p>Page</p> } as never));

  it("shows the bell with the unread count in both headers, 99+ past 99", async () => {
    mocks.unreadCount.mockResolvedValue({ unread: 3 });
    expect(await employeeHeader()).toContain('aria-label="Notifications, 3 unread"');
    mocks.unreadCount.mockResolvedValue({ unread: 100 });
    expect(await employeeHeader()).toContain("(99+)");
    expect(await adminHeader()).toContain("(99+)");
    mocks.unreadCount.mockResolvedValue({ unread: 0 });
    const none = await employeeHeader();
    expect(none).toContain('aria-label="Notifications"');
    expect(none).toContain('href="/notifications"');
  });

  it("leaves the bell out when the notices can't be read, and still renders the page", async () => {
    mocks.unreadCount.mockRejectedValue(new outage.DataUnavailable("down"));
    const employee = await employeeHeader();
    expect(employee).not.toContain('href="/notifications"');
    expect(employee).toContain("<p>Page</p>");
    const admin = await adminHeader();
    expect(admin).not.toContain('href="/notifications"');
    expect(admin).toContain("In the inbox (0)");
  });

  it("lets any other failure of the count through", async () => {
    mocks.unreadCount.mockRejectedValue(new TypeError("bug"));
    await expect(employeeHeader()).rejects.toBeInstanceOf(TypeError);
  });

  it("shows HR the inbox count apart from the bell, never added to it, capped at 10 or more", async () => {
    mocks.unreadCount.mockResolvedValue({ unread: 2 });
    mocks.openGroupCount.mockResolvedValue({ count: 3, more: false });
    const admin = await adminHeader();
    expect(admin).toContain("In the inbox (3)");
    expect(admin).toContain('aria-label="Notifications, 2 unread"');
    expect(admin).not.toContain("(5)");
    mocks.openGroupCount.mockResolvedValue({ count: 10, more: true });
    expect(await adminHeader()).toContain("In the inbox (10 or more)");
  });

  it("leaves the inbox link out when its count can't be read, keeping the bell", async () => {
    mocks.unreadCount.mockResolvedValue({ unread: 1 });
    mocks.openGroupCount.mockRejectedValue(new outage.DataUnavailable("down"));
    const admin = await adminHeader();
    expect(admin).not.toContain("In the inbox");
    expect(admin).toContain('aria-label="Notifications, 1 unread"');
  });

  it("has no inbox link in the employee header, and never reads the inbox count there", async () => {
    expect(await employeeHeader()).not.toContain("In the inbox");
    expect(mocks.openGroupCount).not.toHaveBeenCalled();
  });
});

function findPageFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return findPageFiles(path);
    return entry.name === "page.tsx" ? [path] : [];
  });
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
