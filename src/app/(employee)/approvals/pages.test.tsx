import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RequestForDecision } from "@/lib/data/access/approvals";

vi.mock("server-only", () => ({}));
// The data layer's outage, which the real orUnavailable checks for; nothing else counts as one.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));
vi.mock("@/lib/data/internal/policy", () => outage);

const mocks = vi.hoisted(() => ({
  requireEmployeeAccess: vi.fn(),
  managerQueue: vi.fn(),
  requestForDecision: vi.fn(),
}));

class NotFound extends Error {}
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new NotFound();
  },
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/auth/session", () => ({ requireEmployeeAccess: mocks.requireEmployeeAccess }));
vi.mock("@/lib/data/access/approvals", () => ({
  managerQueue: mocks.managerQueue,
  requestForDecision: mocks.requestForDecision,
}));
vi.mock("@/lib/data/access/request-changes", () => ({
  requestFreshChanges: { decideManagerStep: 300 },
}));
vi.mock("./actions", () => ({ decideManagerStepAction: vi.fn() }));

const { default: QueuePage } = await import("./page");
const { default: ApprovalPage } = await import("./[id]/page");
const { default: ApprovalNotFound } = await import("./[id]/not-found");

/*
 * The manager's pages, for managers and HR only. A request is shown while it waits on the viewer
 * as the requester's manager, or after they decided its step; the read decides that, and anyone
 * else is not found, as for a missing request.
 */

const id = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const manager = { authUserId: "manager", role: "manager", isHr: false };

const request = (overrides: Partial<RequestForDecision> = {}): RequestForDecision => ({
  id,
  formTitle: "Leave request",
  form: { slug: "leave-request", number: 1 },
  requesterName: { given: "Sam", family: "Rivera" },
  requesterPersonId: null,
  state: "pending",
  submittedAt: new Date("2026-12-01T00:00:00Z"),
  finalAt: null,
  version: 2,
  stepIndex: 0,
  stepKind: "manager",
  steps: [
    { kind: "manager", state: "pending" },
    { kind: "hr", state: "waiting" },
  ],
  fields: [{ key: "why", type: "longText", label: "Why", required: true }] as never,
  answers: { why: "Family visit <b>abroad</b>" },
  decisions: [],
  needsManager: false,
  requesterLeft: false,
  may: { approve: true, reject: true, skip: false, close: false },
  ...overrides,
});

const open = async (caps: object, value: RequestForDecision | null, assurance?: object) => {
  mocks.requireEmployeeAccess.mockResolvedValue({ capabilities: caps, assurance });
  mocks.requestForDecision.mockResolvedValue(value);
  return renderToStaticMarkup(await ApprovalPage({ params: Promise.resolve({ id }) } as never));
};
const queuePage = async (caps: object) => {
  mocks.requireEmployeeAccess.mockResolvedValue({ capabilities: caps });
  return renderToStaticMarkup(await QueuePage({ searchParams: Promise.resolve({}) } as never));
};

beforeEach(() => vi.clearAllMocks());

describe("Approvals", () => {
  it("is not found for an employee who manages nobody", async () => {
    await expect(queuePage({ role: "employee", isHr: false })).rejects.toBeInstanceOf(NotFound);
    await expect(open({ role: "employee", isHr: false }, request())).rejects.toBeInstanceOf(
      NotFound,
    );
    expect(mocks.requestForDecision).not.toHaveBeenCalled();
  });

  it("lists a manager's queue by id, and says when it is empty or unreadable", async () => {
    mocks.managerQueue.mockResolvedValue({
      requests: [
        {
          id,
          formTitle: "Leave request",
          requesterName: { given: "Sam", family: "Rivera" },
          stepKind: "manager",
          submittedAt: new Date("2026-12-01T00:00:00Z"),
          needsManager: false,
          requesterLeft: false,
        },
      ],
      full: false,
    });
    expect(await queuePage(manager)).toContain(`href="/approvals/${id}"`);
    mocks.managerQueue.mockResolvedValue({ requests: [], full: false });
    expect(await queuePage({ role: "hr", isHr: true })).toContain("Nothing waiting.");
    mocks.managerQueue.mockRejectedValue(new outage.DataUnavailable());
    expect(await queuePage(manager)).toContain("Not available right now.");
    // Only an outage reads as one: a bug is thrown on.
    mocks.managerQueue.mockRejectedValue(new TypeError("x is undefined"));
    await expect(queuePage(manager)).rejects.toThrow(TypeError);
  });
});

describe("a request opened by its manager", () => {
  it("says the records can't be reached in an outage; not found only when the read finds none", async () => {
    mocks.requireEmployeeAccess.mockResolvedValue({ capabilities: manager });
    mocks.requestForDecision.mockRejectedValue(new outage.DataUnavailable());
    const html = renderToStaticMarkup(
      await ApprovalPage({ params: Promise.resolve({ id }) } as never),
    );
    expect(html).toContain("Not available right now.");
    expect(html).not.toContain("<form");
    await expect(open(manager, null)).rejects.toBeInstanceOf(NotFound);
    const bug = new TypeError("x is undefined");
    mocks.requestForDecision.mockRejectedValue(bug);
    await expect(ApprovalPage({ params: Promise.resolve({ id }) } as never)).rejects.toBe(bug);
  });

  it("answers every not-found the same way, so a stale waiting notice ends on one sentence", () => {
    // Next renders this segment's not-found.tsx for each notFound() the detail page throws.
    const html = renderToStaticMarkup(<ApprovalNotFound />);
    expect(html).toContain(
      "This request isn&#x27;t waiting on you any more, or doesn&#x27;t exist.",
    );
    expect(html).toContain('href="/approvals"');
  });

  it("is not found when the read gives nothing: the requester, a colleague, a missing id", async () => {
    await expect(open(manager, null)).rejects.toBeInstanceOf(NotFound);
  });

  it("posts exactly the binding, with the decision's own fields", async () => {
    const html = await open(manager, request());
    const names = [...html.matchAll(/<(?:input|textarea|button)[^>]*name="([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(names).toEqual(["id", "version", "stepIndex", "stepKind", "note", "outcome", "outcome"]);
    expect(html).toContain('name="stepKind" value="manager"');
    expect(html).toContain('name="version" value="2"');
    expect(html).toContain("Family visit &lt;b&gt;abroad&lt;/b&gt;");
    expect(html).toMatch(
      /aria-describedby="([^" ]+)"[\s\S]*id="\1"[^>]*>The employee will see this note./,
    );
  });

  it("shows a decided request without a form", async () => {
    const html = await open(
      manager,
      request({
        stepIndex: 1,
        stepKind: "hr",
        steps: [
          { kind: "manager", state: "approved" },
          { kind: "hr", state: "pending" },
        ],
        decisions: [
          {
            stepIndex: 0,
            stepKind: "manager",
            outcome: "approved",
            at: new Date("2026-12-02T00:00:00Z"),
            note: null,
            deciderName: null,
          },
        ],
        may: { approve: false, reject: false, skip: false, close: false },
      }),
    );
    expect(html).not.toContain("<form");
    expect(html).toContain("Waiting for the HR step");
    expect(html).toContain("Manager: Approved, 2 December 2026");
  });

  it("shows HR's outcome without its note, and never mentions a note it can't see", async () => {
    // The read gives a manager their own note and only the outcome of HR's decision.
    const html = await open(
      manager,
      request({
        state: "rejected",
        stepIndex: null,
        stepKind: null,
        finalAt: new Date("2026-12-03T00:00:00Z"),
        steps: [
          { kind: "manager", state: "approved" },
          { kind: "hr", state: "rejected" },
        ],
        decisions: [
          {
            stepIndex: 0,
            stepKind: "manager",
            outcome: "approved",
            at: new Date("2026-12-02T00:00:00Z"),
            note: "Enjoy the trip.",
            deciderName: null,
          },
          {
            stepIndex: 1,
            stepKind: "hr",
            outcome: "rejected",
            at: new Date("2026-12-03T00:00:00Z"),
            note: null,
            deciderName: null,
          },
        ],
        may: { approve: false, reject: false, skip: false, close: false },
      }),
    );
    expect(html).toContain("Note: Enjoy the trip.");
    expect(html).toContain("HR: Rejected, 3 December 2026");
    expect(html).not.toContain("Reason");
    expect(html).not.toMatch(/no (reason|note)|hidden|not shown/i);
  });

  it("is not found for an HR member unless it waits on them as the manager", async () => {
    const hr = { authUserId: "hr", role: "hr", isHr: true };
    await expect(
      open(
        hr,
        request({
          stepIndex: 1,
          stepKind: "hr",
          may: { approve: true, reject: true, skip: false, close: true },
        }),
      ),
    ).rejects.toBeInstanceOf(NotFound);
    expect(await open(hr, request(), codeFrom(10))).toContain('data-action="decide"');
  });
});

/** A session whose last code was entered `ago` seconds ago. */
const codeFrom = (ago: number) => ({ aal: "aal2", freshTotpAt: Date.now() / 1000 - ago });

describe("a request opened by an HR member as the requester's manager", () => {
  const hr = { authUserId: "hr", role: "hr", isHr: true };
  const page = `/approvals/${id}`;
  const fields = (html: string) =>
    [...html.matchAll(/<(?:input|textarea|button)[^>]*name="([^"]+)"/g)].map((m) => m[1]);

  it.each([
    ["no code", { aal: "aal2" }],
    ["a code older than five minutes", codeFrom(301)],
    ["a session at aal1", { aal: "aal1", freshTotpAt: Date.now() / 1000 }],
  ])("asks for a code first, with no field, when the session has %s", async (_label, assurance) => {
    const html = await open(hr, request(), assurance);
    expect(html).toContain("Enter a code to act on this request");
    expect(html).toContain(
      `href="/auth/two-factor?reason=fresh&amp;returnTo=${encodeURIComponent(page)}"`,
    );
    expect(fields(html)).toEqual([]);
    expect(html).not.toContain('data-action="decide"');
  });

  it("shows the decision form once the code is fresh", async () => {
    const html = await open(hr, request(), codeFrom(299));
    expect(html).not.toContain("Enter a code to act on this request");
    expect(fields(html)).toEqual([
      "id",
      "version",
      "stepIndex",
      "stepKind",
      "note",
      "outcome",
      "outcome",
    ]);
  });

  it("asks a manager who isn't HR for no code", async () => {
    const html = await open(manager, request(), undefined);
    expect(html).not.toContain("Enter a code");
    expect(html).toContain('data-action="decide"');
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
