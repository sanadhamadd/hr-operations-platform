import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireEmployeeAccess: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
  redirect: vi.fn((to: string) => {
    throw new Error(`REDIRECT ${to}`);
  }),
  listFaqs: vi.fn(),
  getFaq: vi.fn(),
  listPublishedPolicies: vi.fn(),
  getPublishedPolicy: vi.fn(),
}));

vi.mock("server-only", () => ({}));
// The data layer's outage, which the real orUnavailable checks for; measured: every read here
// rejects with it when the database can't be reached.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));
vi.mock("@/lib/data/internal/policy", () => outage);
vi.mock("next/navigation", () => ({ notFound: mocks.notFound, redirect: mocks.redirect }));
vi.mock("@/lib/auth/session", () => ({ requireEmployeeAccess: mocks.requireEmployeeAccess }));
vi.mock("@/lib/data/access/faqs", () => ({ listFaqs: mocks.listFaqs, getFaq: mocks.getFaq }));
// The FAQ page's suggest form posts here; the action itself is tested in its own file.
const suggestAction = vi.hoisted(() => vi.fn());
vi.mock("./[id]/actions", () => ({ suggestChangeAction: suggestAction }));
vi.mock("@/lib/data/access/policies", () => ({
  listPublishedPolicies: mocks.listPublishedPolicies,
  getPublishedPolicy: mocks.getPublishedPolicy,
}));

type Page = (props: { params?: Promise<{ id: string }> }) => Promise<ReactElement>;
const listPage = (await import("./page")).default as Page;
const entryPage = (await import("./[id]/page")).default as Page;

const capabilities = { role: "employee" };
const policyId = "64b7f0c2a1b2c3d4e5f60701";
const faqId = "64b7f0c2a1b2c3d4e5f607aa";
const faq = {
  id: faqId,
  question: "How do I book leave?",
  answer: "Ask your manager.",
  linkedSections: [{ policyId, sectionId: "1a2b3c4d5e6f7a8b" }],
};
const summary = {
  id: policyId,
  slug: "annual-leave",
  title: "Annual leave",
  number: 1,
  publishedAt: new Date("2026-11-02T09:30:00Z"),
};
const otherSummary = { ...summary, id: "64b7f0c2a1b2c3d4e5f60702", slug: "expenses" };
const policy = {
  ...summary,
  versionId: "64b7f0c2a1b2c3d4e5f60711",
  changeNote: "Not for members",
  sections: [{ sectionId: "1a2b3c4d5e6f7a8b", heading: "Booking", body: "Two weeks ahead." }],
};
const entry = (id: string) => entryPage({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireEmployeeAccess.mockResolvedValue({ capabilities });
  mocks.listFaqs.mockResolvedValue([faq]);
  mocks.getFaq.mockResolvedValue({ ...faq, redirectedFrom: null });
  mocks.listPublishedPolicies.mockResolvedValue([summary, otherSummary]);
  mocks.getPublishedPolicy.mockResolvedValue(policy);
});

describe("the FAQ page", () => {
  it("reads the viewer's FAQs and only the published policies they link to", async () => {
    const html = renderToStaticMarkup(await listPage({}));
    expect(mocks.listFaqs).toHaveBeenCalledWith(capabilities);
    expect(mocks.getPublishedPolicy).toHaveBeenCalledOnce();
    expect(mocks.getPublishedPolicy).toHaveBeenCalledWith(capabilities, "annual-leave");
    expect(html).toContain(">FAQ</h1>");
    expect(html).toContain('href="/policies/annual-leave#s-1a2b3c4d5e6f7a8b"');
    expect(html).not.toContain("Not for members");
  });

  it("reads nothing when access is refused", async () => {
    mocks.requireEmployeeAccess.mockRejectedValue(new Error("DENIED"));
    await expect(listPage({})).rejects.toThrow("DENIED");
    expect(mocks.listFaqs).not.toHaveBeenCalled();
  });
});

describe("one FAQ's page", () => {
  it("shows the FAQ the viewer may read, with its section link", async () => {
    const html = renderToStaticMarkup(await entry(faqId));
    expect(mocks.getFaq).toHaveBeenCalledWith(capabilities, faqId);
    expect(html).toContain("<h1>How do I book leave?</h1>");
    expect(html).toContain('href="/policies/annual-leave#s-1a2b3c4d5e6f7a8b"');
  });

  it("links the form the read says the viewer may use, and nothing otherwise", async () => {
    mocks.getFaq.mockResolvedValue({
      ...faq,
      form: { slug: "leave-request", title: "Request leave" },
      redirectedFrom: null,
    });
    const linked = renderToStaticMarkup(await entry(faqId));
    expect(linked).toContain('href="/forms/leave-request"');
    expect(linked).toContain("Fill in the form: Request leave");

    mocks.getFaq.mockResolvedValue({ ...faq, form: null, redirectedFrom: null });
    const plain = renderToStaticMarkup(await entry(faqId));
    expect(plain).not.toContain("/forms/");
    expect(plain).not.toContain("Fill in the form");
  });

  it("offers a member, a manager too, a way to suggest a change, and HR none", async () => {
    for (const role of ["employee", "manager"]) {
      mocks.requireEmployeeAccess.mockResolvedValue({ capabilities: { role, isHr: false } });
      const html = renderToStaticMarkup(await entry(faqId));
      expect(html, role).toContain(">Suggest a change</h2>");
      expect(html, role).toContain(`name="faqId" value="${faqId}"`);
    }
    mocks.requireEmployeeAccess.mockResolvedValue({ capabilities: { role: "hr", isHr: true } });
    expect(renderToStaticMarkup(await entry(faqId))).not.toContain("Suggest a change");
  });

  it("is not found when the viewer may not read it", async () => {
    mocks.getFaq.mockResolvedValue(null);
    await expect(entry(faqId)).rejects.toThrow("NOT_FOUND");
  });

  it("sends a merged FAQ's id once to the FAQ it was merged into", async () => {
    mocks.getFaq.mockResolvedValue({ ...faq, redirectedFrom: "64b7f0c2a1b2c3d4e5f607bb" });
    await expect(entry("64b7f0c2a1b2c3d4e5f607bb")).rejects.toThrow(`REDIRECT /faq/${faqId}`);
    expect(mocks.redirect).toHaveBeenCalledOnce();
  });

  it("reads no policies for an FAQ without links", async () => {
    mocks.getFaq.mockResolvedValue({ ...faq, linkedSections: [], redirectedFrom: null });
    await entry(faqId);
    expect(mocks.listPublishedPolicies).not.toHaveBeenCalled();
  });

  it("reads nothing when access is refused", async () => {
    mocks.requireEmployeeAccess.mockRejectedValue(new Error("DENIED"));
    await expect(entry(faqId)).rejects.toThrow("DENIED");
    expect(mocks.getFaq).not.toHaveBeenCalled();
  });
});

describe("an outage", () => {
  const down = () => new outage.DataUnavailable();
  const unavailableNotEmpty = (html: string) => {
    expect(html).toContain("Not available right now.");
    expect(html).not.toContain("There are no questions to show yet.");
  };

  it("shows the FAQ list as unavailable, whichever of its reads fails", async () => {
    mocks.listFaqs.mockRejectedValueOnce(down());
    unavailableNotEmpty(renderToStaticMarkup(await listPage({})));
    mocks.getPublishedPolicy.mockRejectedValueOnce(down());
    unavailableNotEmpty(renderToStaticMarkup(await listPage({})));
    // A real empty list still says so.
    mocks.listFaqs.mockResolvedValueOnce([]);
    expect(renderToStaticMarkup(await listPage({}))).toContain(
      "There are no questions to show yet.",
    );
  });

  it("shows an FAQ as unavailable, never as not found, whichever of its reads fails", async () => {
    mocks.getFaq.mockRejectedValueOnce(down());
    unavailableNotEmpty(renderToStaticMarkup(await entry(faqId)));
    mocks.listPublishedPolicies.mockRejectedValueOnce(down());
    unavailableNotEmpty(renderToStaticMarkup(await entry(faqId)));
    expect(mocks.notFound).not.toHaveBeenCalled();
    // A real null is still not found.
    mocks.getFaq.mockResolvedValueOnce(null);
    await expect(entry(faqId)).rejects.toThrow("NOT_FOUND");
  });

  it("throws a real bug on from both pages, never showing it as an outage", async () => {
    const bug = new TypeError("x is undefined");
    mocks.listFaqs.mockRejectedValueOnce(bug);
    await expect(listPage({})).rejects.toBe(bug);
    mocks.getFaq.mockRejectedValueOnce(bug);
    await expect(entry(faqId)).rejects.toBe(bug);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
