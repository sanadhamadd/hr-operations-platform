import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RequestForDecision } from "@/lib/data/access/approvals";

vi.mock("server-only", () => ({}));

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
vi.mock("./actions", () => ({ decideManagerStepAction: vi.fn() }));

const { default: QueuePage } = await import("./page");
const { default: ApprovalPage } = await import("./[id]/page");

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

const open = async (caps: object, value: RequestForDecision | null) => {
  mocks.requireEmployeeAccess.mockResolvedValue({ capabilities: caps });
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
    mocks.managerQueue.mockRejectedValue(new Error("down"));
    expect(await queuePage(manager)).toContain("Not available right now.");
  });
});

describe("a request opened by its manager", () => {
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
    expect(await open(hr, request())).toContain('data-action="decide"');
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
