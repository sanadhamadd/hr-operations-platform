import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireEmployeeAccess: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
  listPublishedPolicies: vi.fn(),
  getPublishedPolicy: vi.fn(),
}));

vi.mock("server-only", () => ({}));
// The data layer's outage, which the real orUnavailable checks for; measured: every read here
// rejects with it when the database can't be reached.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));
vi.mock("@/lib/data/internal/policy", () => outage);
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));
vi.mock("@/lib/auth/session", () => ({ requireEmployeeAccess: mocks.requireEmployeeAccess }));
vi.mock("@/lib/data/access/policies", () => ({
  listPublishedPolicies: mocks.listPublishedPolicies,
  getPublishedPolicy: mocks.getPublishedPolicy,
}));

type Page = (props: { params?: Promise<{ slug: string }> }) => Promise<ReactElement>;
const listPage = (await import("./page")).default as Page;
const policyPage = (await import("./[slug]/page")).default as Page;

const capabilities = { role: "employee" };
const published = {
  id: "64b7f0c2a1b2c3d4e5f60710",
  slug: "annual-leave",
  title: "Annual leave",
  number: 2,
  publishedAt: new Date("2026-11-02T09:30:00Z"),
  versionId: "64b7f0c2a1b2c3d4e5f60711",
  changeNote: "Raised the allowance for HR only",
  sections: [{ sectionId: "1a2b3c4d5e6f7a8b", heading: "Allowance", body: "25 days." }],
};
const html = async (page: Page, slug?: string) =>
  renderToStaticMarkup(
    await page(slug === undefined ? {} : { params: Promise.resolve({ slug }) }),
  ).replaceAll("<!-- -->", "");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireEmployeeAccess.mockResolvedValue({ capabilities });
  mocks.listPublishedPolicies.mockResolvedValue([published]);
  mocks.getPublishedPolicy.mockResolvedValue(published);
});

describe("the policies list", () => {
  it("reads only the published policies, with the viewer's capabilities", async () => {
    const markup = await html(listPage);
    expect(mocks.requireEmployeeAccess).toHaveBeenCalledOnce();
    expect(mocks.listPublishedPolicies).toHaveBeenCalledWith(capabilities);
    expect(markup).toContain('href="/policies/annual-leave"');
    expect(markup).toContain(">Policies</h1>");
  });

  it("reads nothing when access is refused", async () => {
    mocks.requireEmployeeAccess.mockRejectedValue(new Error("REDIRECT"));
    await expect(listPage({})).rejects.toThrow("REDIRECT");
    expect(mocks.listPublishedPolicies).not.toHaveBeenCalled();
  });
});

describe("a policy page", () => {
  it("shows the published version, anchored, without its change note", async () => {
    const markup = await html(policyPage, "annual-leave");
    expect(mocks.getPublishedPolicy).toHaveBeenCalledWith(capabilities, "annual-leave");
    expect(markup).toContain("Version 2, published 2026-11-02");
    expect(markup).toContain('<h2 id="s-1a2b3c4d5e6f7a8b">Allowance</h2>');
    expect(markup).not.toContain(published.changeNote);
  });

  it("is not found when there is no published version", async () => {
    mocks.getPublishedPolicy.mockResolvedValue(null);
    await expect(policyPage({ params: Promise.resolve({ slug: "draft-only" }) })).rejects.toThrow(
      "NOT_FOUND",
    );
  });

  it("reads nothing when access is refused", async () => {
    mocks.requireEmployeeAccess.mockRejectedValue(new Error("REDIRECT"));
    await expect(policyPage({ params: Promise.resolve({ slug: "annual-leave" }) })).rejects.toThrow(
      "REDIRECT",
    );
    expect(mocks.getPublishedPolicy).not.toHaveBeenCalled();
  });
});

describe("an outage", () => {
  const down = () => new outage.DataUnavailable();

  it("shows the list and a policy as unavailable, never as empty or not found", async () => {
    mocks.listPublishedPolicies.mockRejectedValueOnce(down());
    const list = await html(listPage);
    expect(list).toContain("Not available right now.");
    expect(list).not.toContain("No policies have been published yet.");
    mocks.getPublishedPolicy.mockRejectedValueOnce(down());
    expect(await html(policyPage, "annual-leave")).toContain("Not available right now.");
    expect(mocks.notFound).not.toHaveBeenCalled();
    // A real empty list and a real null still behave as before.
    mocks.listPublishedPolicies.mockResolvedValueOnce([]);
    expect(await html(listPage)).toContain("No policies have been published yet.");
    mocks.getPublishedPolicy.mockResolvedValueOnce(null);
    await expect(html(policyPage, "annual-leave")).rejects.toThrow("NOT_FOUND");
  });

  it("throws a real bug on from both pages, never showing it as an outage", async () => {
    const bug = new TypeError("x is undefined");
    mocks.listPublishedPolicies.mockRejectedValueOnce(bug);
    await expect(html(listPage)).rejects.toBe(bug);
    mocks.getPublishedPolicy.mockRejectedValueOnce(bug);
    await expect(html(policyPage, "annual-leave")).rejects.toBe(bug);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
