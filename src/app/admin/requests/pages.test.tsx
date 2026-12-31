import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { OpenedRequest } from "@/lib/data/access/approvals";

vi.mock("server-only", () => ({}));
// The data layer's outage, which the real orUnavailable checks for; nothing else counts as one.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));
vi.mock("@/lib/data/internal/policy", () => outage);

const mocks = vi.hoisted(() => ({
  requireHrAccess: vi.fn(),
  hrQueue: vi.fn(),
  openRequestAnswers: vi.fn(),
}));

class NotFound extends Error {}
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new NotFound();
  },
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/auth/session", () => ({ requireHrAccess: mocks.requireHrAccess }));
vi.mock("@/lib/data/access/request-changes", () => ({
  requestFreshChanges: { decideHrStep: 300, skipManagerStep: 300, closeRequest: 300 },
}));
vi.mock("@/lib/data/access/approvals", () => ({
  hrQueue: mocks.hrQueue,
  openRequestAnswers: mocks.openRequestAnswers,
}));
vi.mock("./actions", () => ({
  decideHrStepAction: vi.fn(),
  skipManagerStepAction: vi.fn(),
  closeRequestAction: vi.fn(),
}));

const { default: QueuePage } = await import("./page");
const { default: RequestPage } = await import("./[id]/page");
const { RequestsToDecide } = await import("@/components/inbox/inbox-queues");

/*
 * HR's request pages. What HR may do comes from the read (`may`), which applies the separation
 * rules; the page offers only those forms, never a skip for a leaver, and shows every answer as
 * text. Each form posts the binding and the notice that the employee reads the note.
 */

const id = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const caps = { authUserId: "hr-member", isHr: true, role: "hr" };
const name = { given: "Sam", family: "Rivera" };

const request = (overrides: Partial<OpenedRequest> = {}): OpenedRequest => ({
  id,
  formTitle: "Leave request",
  form: { slug: "leave-request", number: 1 },
  requesterName: name,
  requesterPersonId: "507f1f77bcf86cd799439011",
  state: "pending",
  submittedAt: new Date("2026-12-01T00:00:00Z"),
  finalAt: null,
  version: 3,
  stepIndex: 1,
  stepKind: "hr",
  steps: [
    { kind: "manager", state: "approved" },
    { kind: "hr", state: "pending" },
  ],
  fields: [{ key: "why", type: "longText", label: "Why", required: true }] as never,
  answers: { why: "Family visit <b>abroad</b>" },
  decisions: [
    {
      stepIndex: 0,
      stepKind: "manager",
      outcome: "approved",
      at: new Date("2026-12-02T00:00:00Z"),
      note: "Enjoy the trip.",
      deciderName: { given: "Alex", family: "Kim" },
    },
  ],
  needsManager: false,
  requesterLeft: false,
  may: { approve: true, reject: true, skip: false, close: true },
  answersHidden: null,
  waitingOnViewer: false,
  ...overrides,
});

const render = async (value: OpenedRequest | null) => {
  mocks.openRequestAnswers.mockResolvedValue(value);
  return renderToStaticMarkup(await RequestPage({ params: Promise.resolve({ id }) } as never));
};
/** A code entered `ago` seconds before now. */
const freshCode = (ago = 10) => ({ aal: "aal2", freshTotpAt: Date.now() / 1000 - ago });
const forms = (html: string) => [...html.matchAll(/data-action="(\w+)"/g)].map((m) => m[1]);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireHrAccess.mockResolvedValue({ capabilities: caps, assurance: freshCode() });
});

describe("HR's queue", () => {
  const queued = {
    id,
    formTitle: "Leave request",
    requesterName: name,
    stepKind: "manager",
    submittedAt: new Date("2026-12-01T00:00:00Z"),
    needsManager: true,
    requesterLeft: false,
  };

  it("links each request by id and says what only HR can do", async () => {
    mocks.hrQueue.mockResolvedValue({
      requests: [queued, { ...queued, id: "x", needsManager: false, requesterLeft: true }],
      full: false,
    });
    const html = renderToStaticMarkup(
      await QueuePage({ searchParams: Promise.resolve({}) } as never),
    );
    expect(html).toContain(`href="/admin/requests/${id}"`);
    expect(html).toContain("No manager can decide: move it on or close it");
    expect(html).toContain("They have left: close it");
    expect(html).toContain("Sam Rivera");
  });

  it.each([
    ["empty", { requests: [], full: false }, "Nothing waiting."],
    ["unreadable", null, "Not available right now."],
    ["full", { requests: [queued], full: true }, "Decide these to see the rest."],
  ])("says so when %s", async (_label, queue, words) => {
    if (queue === null) mocks.hrQueue.mockRejectedValue(new outage.DataUnavailable());
    else mocks.hrQueue.mockResolvedValue(queue);
    const html = renderToStaticMarkup(
      await QueuePage({ searchParams: Promise.resolve({ done: "closed" }) } as never),
    );
    expect(html).toContain(words);
    expect(html).toContain("The request was closed.");
  });
});

describe("a request opened by HR", () => {
  it("says the records can't be reached in an outage; not found only when the read finds none", async () => {
    mocks.openRequestAnswers.mockRejectedValue(new outage.DataUnavailable());
    const html = renderToStaticMarkup(
      await RequestPage({ params: Promise.resolve({ id }) } as never),
    );
    expect(html).toContain("Not available right now.");
    expect(html).not.toContain("<form");
    await expect(render(null)).rejects.toBeInstanceOf(NotFound);
    // Only an outage reads as one: a bug is thrown on, at the page and the queue.
    const bug = new TypeError("x is undefined");
    mocks.openRequestAnswers.mockRejectedValue(bug);
    await expect(RequestPage({ params: Promise.resolve({ id }) } as never)).rejects.toBe(bug);
    mocks.hrQueue.mockRejectedValue(bug);
    await expect(QueuePage({ searchParams: Promise.resolve({}) } as never)).rejects.toBe(bug);
  });

  it("is not found when the read gives nothing (F13)", async () => {
    await expect(render(null)).rejects.toBeInstanceOf(NotFound);
  });

  it("offers the HR decision and close, with the binding on each form", async () => {
    const html = await render(request());
    expect(forms(html)).toEqual(["decide", "close"]);
    for (const [field, value] of [
      ["id", id],
      ["version", "3"],
      ["stepIndex", "1"],
      ["stepKind", "hr"],
    ]) {
      expect(html.match(new RegExp(`name="${field}" value="${value}"`, "g"))).toHaveLength(2);
    }
  });

  it("shows answers and notes as text, with who decided", async () => {
    const html = await render(request());
    expect(html).toContain("Family visit &lt;b&gt;abroad&lt;/b&gt;");
    expect(html).toContain("Note: Enjoy the trip.");
    expect(html).toContain("by Alex Kim");
    expect(html).toContain('href="/admin/people/507f1f77bcf86cd799439011"');
  });

  it("puts the notice beside every note and reason field", async () => {
    const html = await render(
      request({
        stepIndex: 0,
        stepKind: "manager",
        needsManager: true,
        may: { approve: false, reject: false, skip: true, close: true },
      }),
    );
    expect(forms(html)).toEqual(["skip", "close"]);
    const fields = [...html.matchAll(/<textarea[^>]*aria-describedby="([^"]+)"/g)];
    expect(fields).toHaveLength(2);
    for (const [, describedBy] of fields) {
      const noticeId = describedBy!.split(" ")[0]!;
      expect(html).toContain(`id="${noticeId}"`);
      expect(html).toMatch(new RegExp(`id="${noticeId}"[^>]*>The employee will see this note.<`));
    }
  });

  it("never offers a skip on a leaver's request, only close", async () => {
    const html = await render(
      request({
        stepIndex: 0,
        stepKind: "manager",
        requesterLeft: true,
        needsManager: true,
        may: { approve: false, reject: false, skip: true, close: true },
      }),
    );
    expect(forms(html)).toEqual(["close"]);
    expect(html).toContain("They have left the organisation. Only HR can end this request");
    expect(html).not.toContain("still needs HR");
  });

  it("offers approve, reject and close on a leaver's request at the HR step, with the notice", async () => {
    const html = await render(
      request({
        requesterLeft: true,
        may: { approve: true, reject: true, skip: false, close: true },
      }),
    );
    expect(forms(html)).toEqual(["decide", "close"]);
    expect(html).toContain('value="approved"');
    expect(html).toContain('value="rejected"');
    expect(html).toContain("Close this request unless it still needs HR&#x27;s decision.");
    expect(html).not.toContain("Only HR can end this request");
  });

  it("offers nothing the read doesn't allow: their own request, or after deciding step one", async () => {
    const html = await render(
      request({ may: { approve: false, reject: false, skip: false, close: false } }),
    );
    expect(forms(html)).toEqual([]);
  });

  it("hides the answers while access recording is down, offering close but no decision", async () => {
    expect(await render(request())).not.toContain(
      "The answers and notes are hidden because access recording is down",
    );
    const html = await render(
      request({
        answers: null,
        answersHidden: "recording_down",
        may: { approve: false, reject: false, skip: false, close: true },
      }),
    );
    expect(html).toContain("The answers and notes are hidden because access recording is down");
    expect(html).toContain("The answers are hidden while access recording is down.");
    expect(html).not.toContain("no longer kept");
    expect(html).toContain(
      "Approve and reject are unavailable until recording is back; skip and close still work.",
    );
    expect(forms(html)).toEqual(["close"]);
  });

  it("says nothing of deciding on an ended request while access recording is down", async () => {
    const html = await render(
      request({
        state: "approved",
        stepIndex: null,
        stepKind: null,
        answers: null,
        answersHidden: "recording_down",
        may: { approve: false, reject: false, skip: false, close: false },
      }),
    );
    expect(html).toContain("The answers and notes are hidden because access recording is down");
    expect(html).not.toContain("Approve and reject are unavailable");
    expect(forms(html)).toEqual([]);
  });

  it("still offers the skip on a manager step while access recording is down", async () => {
    const html = await render(
      request({
        stepIndex: 0,
        stepKind: "manager",
        needsManager: true,
        answers: null,
        answersHidden: "recording_down",
        may: { approve: false, reject: false, skip: true, close: true },
      }),
    );
    expect(html).toContain("The answers and notes are hidden because access recording is down");
    expect(forms(html)).toEqual(["skip", "close"]);
  });

  it("shows the address-change notice for that form only", async () => {
    const address = await render(request({ form: { slug: "address-change", number: 1 } }));
    expect(address).toContain("Change the address on their People record.");
    expect(await render(request())).not.toContain("Change the address");
  });

  it("asks for a code before showing any field, so nothing typed is lost to it", async () => {
    for (const assurance of [freshCode(301), { aal: "aal1" }, undefined]) {
      mocks.requireHrAccess.mockResolvedValue({ capabilities: caps, assurance });
      const html = await render(request());
      expect(forms(html)).toEqual([]);
      expect(html).not.toContain("<textarea");
      expect(html).toContain("Enter a code to act on this request");
      expect(html).toContain(
        `href="/auth/two-factor?${new URLSearchParams({ reason: "fresh", returnTo: `/admin/requests/${id}` }).toString().replace(/&/g, "&amp;")}"`,
      );
    }
    mocks.requireHrAccess.mockResolvedValue({ capabilities: caps, assurance: freshCode() });
    const html = await render(request());
    expect(forms(html)).toEqual(["decide", "close"]);
    expect(html).not.toContain("Enter a code to act on this request");
  });

  it("asks for no code when there is nothing to do", async () => {
    mocks.requireHrAccess.mockResolvedValue({ capabilities: caps, assurance: undefined });
    const html = await render(
      request({ may: { approve: false, reject: false, skip: false, close: false } }),
    );
    expect(html).not.toContain("Enter a code");
  });

  it("offers no form once the request has ended", async () => {
    const html = await render(
      request({
        state: "approved",
        stepIndex: null,
        stepKind: null,
        finalAt: new Date("2026-12-03T00:00:00Z"),
        may: { approve: false, reject: false, skip: false, close: false },
      }),
    );
    expect(forms(html)).toEqual([]);
    expect(html).toContain("Approved, 3 December 2026");
  });
});

describe("HR's inbox queue of requests", () => {
  const queued = (overrides = {}) => ({
    id,
    formTitle: "Leave request",
    requesterName: null,
    stepKind: "hr" as const,
    submittedAt: new Date("2026-12-01T00:00:00Z"),
    needsManager: false,
    requesterLeft: false,
    ...overrides,
  });

  it("counts what waits and what only HR can move on, linking each", () => {
    const html = renderToStaticMarkup(
      <RequestsToDecide
        queue={{ requests: [queued(), queued({ id: "b", needsManager: true })], full: true }}
      />,
    );
    expect(html).toContain(
      "2 or more waiting, of which 1 with no manager to decide (move on or close).",
    );
    expect(html).toContain(`href="/admin/requests/${id}"`);
    expect(html).toContain("(No manager can decide: move it on or close it)");
    expect(html).toContain('href="/admin/requests"');
  });

  it("flags a leaver's request at the manager step to close, and at the HR step only as left", () => {
    const html = renderToStaticMarkup(
      <RequestsToDecide
        queue={{
          requests: [
            queued({ id: "a", stepKind: "manager", needsManager: true }),
            queued({ id: "b", stepKind: "manager", requesterLeft: true }),
            queued({ id: "c", stepKind: "hr", requesterLeft: true }),
          ],
          full: false,
        }}
      />,
    );
    expect(html).toContain(
      "3 waiting, of which 1 with no manager to decide (move on or close) and 2 from people who have left.",
    );
    expect(html).toContain("(They have left: close it)");
    expect(html).toContain("(They have left)");
    expect(html).not.toContain("close only");
    expect(html).not.toMatch(/left[^<]*move on/);
  });

  it("says so when empty or unreadable", () => {
    expect(
      renderToStaticMarkup(<RequestsToDecide queue={{ requests: [], full: false }} />),
    ).toContain("Nothing waiting.");
    expect(renderToStaticMarkup(<RequestsToDecide queue={null} />)).toContain(
      "Not available right now.",
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
