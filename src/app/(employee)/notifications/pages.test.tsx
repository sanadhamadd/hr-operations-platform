import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Notice } from "@/lib/data/access/notifications";

vi.mock("server-only", () => ({}));
// The data layer's outage, which the real orUnavailable checks for; nothing else counts as one.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));
vi.mock("@/lib/data/internal/policy", () => outage);

const mocks = vi.hoisted(() => ({
  requireEmployeeAccess: vi.fn(),
  myNotifications: vi.fn(),
  unreadCount: vi.fn(),
  markNoticeRead: vi.fn(),
  markAllNoticesRead: vi.fn(),
}));

vi.mock("@/lib/auth/session", () => ({ requireEmployeeAccess: mocks.requireEmployeeAccess }));
vi.mock("@/lib/data/access/notifications", () => ({
  myNotifications: mocks.myNotifications,
  unreadCount: mocks.unreadCount,
  markNoticeRead: mocks.markNoticeRead,
  markAllNoticesRead: mocks.markAllNoticesRead,
}));
vi.mock("./actions", () => ({ openNoticeAction: vi.fn(), markAllNoticesReadAction: vi.fn() }));

const { default: NotificationsPage } = await import("./page");

/*
 * The viewer's notices: fixed sentences only, unread ones marked, and a GET that marks nothing.
 */

const caps = { authUserId: "member", role: "employee", isHr: false };
const requestId = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

const notice = (overrides: Partial<Notice> = {}): Notice => ({
  id: "b".repeat(64),
  kind: "request.approved",
  ref: { type: "request", id: requestId },
  createdAt: new Date("2026-12-01T09:00:00Z"),
  read: false,
  ...overrides,
});

const render = async (
  notices: Notice[] | Error,
  query: Record<string, string> = {},
  unread: number | Error = Array.isArray(notices) ? notices.filter((n) => !n.read).length : 0,
) => {
  if (notices instanceof Error) mocks.myNotifications.mockRejectedValue(notices);
  else mocks.myNotifications.mockResolvedValue(notices);
  if (unread instanceof Error) mocks.unreadCount.mockRejectedValue(unread);
  else mocks.unreadCount.mockResolvedValue({ unread });
  return renderToStaticMarkup(
    await NotificationsPage({ searchParams: Promise.resolve(query) } as never),
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireEmployeeAccess.mockResolvedValue({ capabilities: caps });
});

describe("the notifications page", () => {
  it("shows each notice's fixed sentence, as a post of its id, and no id or address as text", async () => {
    const html = await render([
      notice({ id: "c".repeat(64), kind: "request.waiting" }),
      notice({ id: "d".repeat(64), kind: "question.answered", read: true }),
    ]);
    expect(html).toContain("A request is waiting for your decision");
    expect(html).toContain("HR answered a question you asked");
    expect(html).toContain(`name="id" value="${"c".repeat(64)}"`);
    const text = html.replace(/<[^>]*>/g, " ");
    expect(text).not.toContain("c".repeat(64));
    expect(text).not.toContain(requestId);
    expect(html).not.toContain(`/requests/${requestId}`);
    expect(html).not.toContain(`/approvals/${requestId}`);
  });

  it("marks unread notices and offers to mark all read only while any are unread", async () => {
    const unread = await render([notice(), notice({ id: "e".repeat(64), read: true })]);
    expect(unread.match(/New: /g)).toHaveLength(1);
    expect(unread).toContain("Mark all as read");
    // The words say what it does: the latest 100, as the bell counts, never "all" there are.
    expect(unread).toContain('aria-describedby="mark-all-scope"');
    expect(unread).toContain(
      '<span id="mark-all-scope">Marks your latest 100 notices as read.</span>',
    );
    const allRead = await render([notice({ read: true })]);
    expect(allRead).not.toContain("New: ");
    expect(allRead).not.toContain("Mark all as read");
  });

  it("offers to mark all read whenever the bell counts unread notices, even beyond the list", async () => {
    // Every listed notice is read, but the bell's window of 100 holds 3 unread ones further down.
    const beyond = await render([notice({ read: true })], {}, 3);
    expect(beyond).not.toContain("New: ");
    expect(beyond).toContain("Mark all as read");
    expect(await render([notice()], {}, 0)).not.toContain("Mark all as read");
  });

  it("falls back to the list for the button when the count can't be read", async () => {
    const html = await render([notice()], {}, new outage.DataUnavailable("down"));
    expect(html).toContain("Mark all as read");
    expect(html).toContain("New: ");
  });

  it("marks nothing when it is read", async () => {
    await render([notice(), notice({ id: "f".repeat(64) })]);
    expect(mocks.myNotifications).toHaveBeenCalledWith(caps);
    expect(mocks.markNoticeRead).not.toHaveBeenCalled();
    expect(mocks.markAllNoticesRead).not.toHaveBeenCalled();
  });

  it("has an empty state", async () => {
    expect(await render([])).toContain("You have no notices.");
  });

  it("shows each message from a query word, and nothing for an unknown one", async () => {
    expect(await render([], { gone: "1" })).toContain("That notice is no longer available.");
    expect(await render([], { error: "forbidden" })).toContain("didn&#x27;t come from this site");
    expect(await render([], { error: "unavailable" })).toContain("Notices can&#x27;t be reached");
    expect(await render([], { error: "toString" })).not.toContain('role="status"');
    expect(await render([], { error: "gone" })).not.toContain('role="status"');
  });

  it("says the records can't be reached in an outage, and lets any other failure through", async () => {
    const html = await render(new outage.DataUnavailable("down"));
    expect(html).toContain("The records can&#x27;t be reached just now.");
    await expect(render(new TypeError("bug"))).rejects.toBeInstanceOf(TypeError);
  });

  it("after a mark that failed, still shows the notice as new beside the message", async () => {
    // Opening redirects here with error=unavailable when the mark's insert fails (the action's
    // test); the notice was never marked, so the list reads it as unread.
    const html = await render([notice()], { error: "unavailable" });
    expect(html).toContain("Notices can&#x27;t be reached");
    expect(html).toContain("New: ");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
