import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireEmployeeAccess: vi.fn(),
  listMyRequests: vi.fn(),
  getMyRequest: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("not found");
  }),
}));

vi.mock("server-only", () => ({}));
// The data layer's outage, which the real orUnavailable checks for; nothing else counts as one.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));
vi.mock("@/lib/data/internal/policy", () => outage);
vi.mock("next/navigation", () => ({ notFound: mocks.notFound, redirect: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({ requireEmployeeAccess: mocks.requireEmployeeAccess }));
vi.mock("./actions", () => ({ withdrawRequestAction: vi.fn() }));
vi.mock("@/lib/data/access/requests", () => ({
  listMyRequests: mocks.listMyRequests,
  getMyRequest: mocks.getMyRequest,
}));

type Props = { params?: Promise<object>; searchParams?: Promise<object> };
const listPage = (await import("./page")).default as (props: Props) => Promise<ReactElement>;
const requestPage = (await import("./[id]/page")).default as (
  props: Props,
) => Promise<ReactElement>;

const capabilities = { role: "employee" };
const id = "00000000-0000-4000-8000-000000000001";
const listing = (change: object = {}) => ({
  id,
  formTitle: "Leave <b>request</b>",
  state: "pending",
  waitingOn: "manager",
  submittedAt: new Date("2026-12-17T10:00:00Z"),
  finalAt: null,
  ...change,
});
const request = (change: object = {}) => ({
  ...listing(),
  version: 1,
  form: { slug: "leave", number: 1 },
  steps: [
    { kind: "manager", state: "pending" },
    { kind: "hr", state: "waiting" },
  ],
  fields: [
    { key: "reason", label: "Reason", type: "text", required: true, maxLength: 200 },
    { key: "days", label: "Days off", type: "dateRange", required: true },
  ],
  answers: { reason: "<script>x</script>", days: { start: "2027-01-04", end: "2027-01-08" } },
  decisions: [],
  ...change,
});

/** The page without React's form-replay script, so any other script is caught. */
const formReplay =
  /<script>addEventListener\("submit",function\(a\)\{if\(!a\.defaultPrevented\)\{[^<]*<\/script>/g;
const withoutFormReplay = (html: string) => html.replace(formReplay, "");

const list = async (after?: string) =>
  renderToStaticMarkup(
    await listPage({ searchParams: Promise.resolve(after === undefined ? {} : { after }) }),
  );
const show = async (requestId = id) =>
  renderToStaticMarkup(await requestPage({ params: Promise.resolve({ id: requestId }) }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireEmployeeAccess.mockResolvedValue({ capabilities });
  mocks.listMyRequests.mockResolvedValue({ requests: [], next: null });
  mocks.getMyRequest.mockResolvedValue(request());
});

describe("an outage", () => {
  it("says the records can't be reached: never an empty list, never not found", async () => {
    mocks.listMyRequests.mockRejectedValue(new outage.DataUnavailable());
    mocks.getMyRequest.mockRejectedValue(new outage.DataUnavailable());
    for (const html of [await list(), await show()]) {
      expect(html).toContain("Not available right now.");
      expect(html).not.toContain("submitted any requests");
    }
    expect(mocks.notFound).not.toHaveBeenCalled();
    // A request the read doesn't find is still not found, and a bug is never an outage.
    mocks.getMyRequest.mockResolvedValue(null);
    await expect(show()).rejects.toThrow("not found");
    const bug = new TypeError("x is undefined");
    mocks.listMyRequests.mockRejectedValue(bug);
    mocks.getMyRequest.mockRejectedValue(bug);
    await expect(list()).rejects.toBe(bug);
    await expect(show()).rejects.toBe(bug);
  });
});

describe("my requests", () => {
  it("reads the viewer's own requests, with one heading", async () => {
    const html = await list();
    expect(mocks.listMyRequests).toHaveBeenCalledWith(capabilities, undefined);
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain("You haven&#x27;t submitted any requests yet.");
  });

  it("shows each request as text, with who it waits on or how it ended", async () => {
    mocks.listMyRequests.mockResolvedValue({
      requests: [
        listing(),
        listing({
          id: "00000000-0000-4000-8000-000000000002",
          state: "rejected",
          waitingOn: null,
          finalAt: new Date("2026-12-18T00:00:00Z"),
        }),
      ],
      next: null,
    });
    const html = await list();
    expect(html).toContain("Leave &lt;b&gt;request&lt;/b&gt;");
    expect(html).not.toContain("<b>");
    expect(html).toContain("Submitted 17 December 2026. Waiting for your manager.");
    expect(html).toContain("Rejected, 18 December 2026.");
    expect(html).toContain(`href="/requests/${id}"`);
  });

  it("passes the cursor as it came, and links to the next page", async () => {
    mocks.listMyRequests.mockResolvedValue({ requests: [listing()], next: "c/u r" });
    const html = await list("previous");
    expect(mocks.listMyRequests).toHaveBeenCalledWith(capabilities, "previous");
    expect(html).toContain('href="/requests?after=c%2Fu%20r"');
  });
});

describe("one request", () => {
  it("reads the request for the viewer, and one that isn't theirs is not found", async () => {
    await show();
    expect(mocks.getMyRequest).toHaveBeenCalledWith(capabilities, id);
    mocks.getMyRequest.mockResolvedValue(null);
    await expect(show("00000000-0000-4000-8000-000000000009")).rejects.toThrow("not found");
  });

  it("shows the answers as text, on the form version used", async () => {
    const html = await show();
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
    // No script but React's own form-replay script, which it adds to any page with an action form.
    expect(withoutFormReplay(html)).not.toMatch(/<script/i);
    expect(html).toContain("4 January 2027 to 8 January 2027");
  });

  it("shows each decision with its note or reason, but no decider", async () => {
    mocks.getMyRequest.mockResolvedValue(
      request({
        state: "rejected",
        waitingOn: null,
        finalAt: new Date("2026-12-18T00:00:00Z"),
        version: 3,
        steps: [
          { kind: "manager", state: "approved" },
          { kind: "hr", state: "rejected" },
        ],
        decisions: [
          {
            stepIndex: 0,
            stepKind: "manager",
            outcome: "approved",
            at: new Date("2026-12-17T12:00:00Z"),
            note: "Enjoy <b>it</b>.",
          },
          {
            stepIndex: 1,
            stepKind: "hr",
            outcome: "rejected",
            at: new Date("2026-12-18T00:00:00Z"),
            note: "Not <i>this</i> week.",
          },
        ],
      }),
    );
    const html = await show();
    expect(html).toContain("Your manager: Approved, 17 December 2026");
    expect(html).toContain("HR: Rejected, 18 December 2026");
    // An approval's words are a note; a reject's, a reason.
    expect(html).toContain("Note: Enjoy &lt;b&gt;it&lt;/b&gt;.");
    expect(html).toContain("Reason: Not &lt;i&gt;this&lt;/i&gt; week.");
    expect(html).not.toContain("Reason: Enjoy");
    // An ended request offers no withdraw.
    expect(html).not.toContain("Withdraw this request");
  });

  it("offers a pending request's withdraw, bound to its version", async () => {
    mocks.getMyRequest.mockResolvedValue(request({ version: 2 }));
    const html = await show();
    expect(html).toContain("<summary>Withdraw this request</summary>");
    expect(html).toContain(`<input type="hidden" name="requestId" value="${id}"/>`);
    expect(html).toContain('<input type="hidden" name="version" value="2"/>');
    // React's form-replay script is the only one, once, and nothing else is removed with it.
    expect(html.match(formReplay)).toHaveLength(1);
    expect(withoutFormReplay(html)).not.toMatch(/<script/i);
  });

  it.each([
    ["skipped", "Your manager: Skipped"],
    ["closed", "Your manager: Closed by HR"],
  ])("labels a %s step's words as a reason", async (outcome, line) => {
    mocks.getMyRequest.mockResolvedValue(
      request({
        state: outcome === "closed" ? "closed" : "pending",
        decisions: [
          {
            stepIndex: 0,
            stepKind: "manager",
            outcome,
            at: new Date("2026-12-17T12:00:00Z"),
            note: "No manager.",
          },
        ],
      }),
    );
    const html = await show();
    expect(html).toContain(line);
    expect(html).toContain("Reason: No manager.");
  });

  it("says when the answers are no longer kept", async () => {
    mocks.getMyRequest.mockResolvedValue(request({ answers: null }));
    expect(await show()).toContain("The answers to this request are no longer kept.");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
