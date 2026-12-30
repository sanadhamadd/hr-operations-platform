import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// The data layer's outage, which the real orUnavailable checks for; nothing else counts as one.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));
vi.mock("@/lib/data/internal/policy", () => outage);

const mocks = vi.hoisted(() => {
  class Redirect extends Error {
    constructor(readonly to: string) {
      super(`redirect ${to}`);
    }
  }
  return {
    Redirect,
    sameOrigin: true,
    order: [] as string[],
    requireEmployeeAccess: vi.fn(),
    markNoticeRead: vi.fn(),
    markAllNoticesRead: vi.fn(),
    revalidatePath: vi.fn(),
  };
});

vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new mocks.Redirect(to);
  },
}));
vi.mock("@/lib/auth/request-origin", () => ({
  sameOriginAction: async () => {
    mocks.order.push("origin");
    return mocks.sameOrigin;
  },
}));
vi.mock("@/lib/auth/session", () => ({ requireEmployeeAccess: mocks.requireEmployeeAccess }));
vi.mock("@/lib/data/access/notifications", () => ({
  markNoticeRead: mocks.markNoticeRead,
  markAllNoticesRead: mocks.markAllNoticesRead,
}));

const { markAllNoticesReadAction, openNoticeAction } = await import("./actions");

/*
 * Opening a notice and marking all read: the origin, then the session, then the notice's id and
 * nothing else from the form. Where the viewer lands comes from what the notice service returns
 * for the viewer's own notice, never from the post.
 */

const caps = { authUserId: "member", role: "employee", isHr: false };
const noticeId = "a".repeat(64);
const requestId = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

const destination = async (action: Promise<void>) => {
  const error = await action.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(mocks.Redirect);
  return (error as InstanceType<typeof mocks.Redirect>).to;
};

/** A form whose reads are recorded, so the test sees when the action first looks at it. */
const formWith = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(values)) data.append(name, value);
  const get = data.get.bind(data);
  data.get = (name: string) => {
    mocks.order.push(`form:${name}`);
    return get(name);
  };
  return data;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sameOrigin = true;
  mocks.order = [];
  mocks.requireEmployeeAccess.mockImplementation(async () => {
    mocks.order.push("session");
    return { capabilities: caps };
  });
  mocks.markNoticeRead.mockResolvedValue({
    kind: "request.approved",
    ref: { type: "request", id: requestId },
  });
  mocks.markAllNoticesRead.mockResolvedValue({ marked: 3 });
});

describe("opening a notice", () => {
  it("refuses a post from another site before the session, and reads and writes nothing", async () => {
    mocks.sameOrigin = false;
    expect(await destination(openNoticeAction(formWith({ id: noticeId })))).toBe(
      "/notifications?error=forbidden",
    );
    expect(mocks.order).toEqual(["origin"]);
    expect(mocks.markNoticeRead).not.toHaveBeenCalled();
  });

  it("asks for the session before it reads the form", async () => {
    await destination(openNoticeAction(formWith({ id: noticeId })));
    expect(mocks.order.slice(0, 3)).toEqual(["origin", "session", "form:id"]);
    expect(mocks.markNoticeRead).toHaveBeenCalledWith(caps, noticeId);
  });

  it("lands on the page worked out from the returned notice, ignoring any address in the form", async () => {
    const to = await destination(
      openNoticeAction(
        formWith({ id: noticeId, href: "https://evil.example", next: "/admin", page: "//x" }),
      ),
    );
    expect(to).toBe(`/requests/${requestId}`);
    expect(mocks.order.filter((step) => step.startsWith("form:"))).toEqual(["form:id"]);
  });

  it("reads both portals' layouts again after a mark, so the bell drops the opened notice", async () => {
    await destination(openNoticeAction(formWith({ id: noticeId })));
    expect(mocks.revalidatePath).toHaveBeenCalledExactlyOnceWith("/", "layout");
  });

  it("reads nothing again when nothing was marked: another site, a gone notice, an outage", async () => {
    mocks.sameOrigin = false;
    await destination(openNoticeAction(formWith({ id: noticeId })));
    mocks.sameOrigin = true;
    mocks.markNoticeRead.mockResolvedValueOnce(null);
    await destination(openNoticeAction(formWith({ id: noticeId })));
    mocks.markNoticeRead.mockRejectedValueOnce(new outage.DataUnavailable("down"));
    await destination(openNoticeAction(formWith({ id: noticeId })));
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("sends a waiting request to the approval page", async () => {
    mocks.markNoticeRead.mockResolvedValue({
      kind: "request.waiting",
      ref: { type: "request", id: requestId },
    });
    expect(await destination(openNoticeAction(formWith({ id: noticeId })))).toBe(
      `/approvals/${requestId}`,
    );
  });

  it("says the notice is gone when it isn't the viewer's, has expired, or points nowhere it should", async () => {
    mocks.markNoticeRead.mockResolvedValueOnce(null);
    expect(await destination(openNoticeAction(formWith({ id: noticeId })))).toBe(
      "/notifications?gone=1",
    );
    mocks.markNoticeRead.mockResolvedValueOnce({
      kind: "something.new",
      ref: { type: "x", id: "y" },
    });
    expect(await destination(openNoticeAction(formWith({ id: noticeId })))).toBe(
      "/notifications?gone=1",
    );
  });

  it("stays on the list, saying notices can't be reached, when marking fails; it doesn't open the page", async () => {
    mocks.markNoticeRead.mockRejectedValue(new outage.DataUnavailable("down"));
    expect(await destination(openNoticeAction(formWith({ id: noticeId })))).toBe(
      "/notifications?error=unavailable",
    );
  });

  it("lets any other failure through", async () => {
    mocks.markNoticeRead.mockRejectedValue(new TypeError("bug"));
    await expect(openNoticeAction(formWith({ id: noticeId }))).rejects.toBeInstanceOf(TypeError);
  });
});

describe("marking all notices read", () => {
  it("refuses a post from another site before the session", async () => {
    mocks.sameOrigin = false;
    expect(await destination(markAllNoticesReadAction())).toBe("/notifications?error=forbidden");
    expect(mocks.requireEmployeeAccess).not.toHaveBeenCalled();
    expect(mocks.markAllNoticesRead).not.toHaveBeenCalled();
  });

  it("marks the viewer's notices once and returns to the list", async () => {
    expect(await destination(markAllNoticesReadAction())).toBe("/notifications");
    expect(mocks.markAllNoticesRead).toHaveBeenCalledOnce();
    expect(mocks.markAllNoticesRead).toHaveBeenCalledWith(caps);
    expect(mocks.revalidatePath).toHaveBeenCalledExactlyOnceWith("/", "layout");
  });

  it("says notices can't be reached when marking fails", async () => {
    mocks.markAllNoticesRead.mockRejectedValue(new outage.DataUnavailable("down"));
    expect(await destination(markAllNoticesReadAction())).toBe("/notifications?error=unavailable");
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
