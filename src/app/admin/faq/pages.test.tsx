import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireHrAccess: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
  listFaqsForHr: vi.fn(),
  getFaqForEdit: vi.fn(),
  listFaqVersions: vi.fn(),
  listDepartments: vi.fn(),
  listPublishedPolicies: vi.fn(),
  getPublishedPolicy: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));
vi.mock("@/lib/auth/session", () => ({ requireHrAccess: mocks.requireHrAccess }));
vi.mock("@/lib/data/access/faqs", () => ({
  listFaqsForHr: mocks.listFaqsForHr,
  getFaqForEdit: mocks.getFaqForEdit,
  listFaqVersions: mocks.listFaqVersions,
}));
vi.mock("@/lib/data/access/org", () => ({ listDepartments: mocks.listDepartments }));
vi.mock("@/lib/data/access/policies", () => ({
  listPublishedPolicies: mocks.listPublishedPolicies,
  getPublishedPolicy: mocks.getPublishedPolicy,
}));
// The forms are client components tested on their own; here each renders what it was given.
vi.mock("@/components/faq/faq-forms", () => {
  const form = (name: string) =>
    function MockForm(props: object) {
      return <form data-form={name}>{JSON.stringify(props)}</form>;
    };
  return {
    FaqEditor: form("editor"),
    RestoreForm: form("restore"),
    ConfirmReviewForm: form("confirm"),
  };
});

type Props = { params?: Promise<{ id: string }>; searchParams?: Promise<Record<string, unknown>> };
type Page = (props: Props) => Promise<ReactElement>;

const list = (await import("./page")).default as Page;
const create = (await import("./new/page")).default as Page;
const edit = (await import("./[id]/page")).default as Page;
const history = (await import("./[id]/history/page")).default as Page;

const id = "64b7f0c2a1b2c3d4e5f60710";
const policyId = "64b7f0c2a1b2c3d4e5f60720";
const departmentId = "64b7f0c2a1b2c3d4e5f60730";
const caps = { isHr: true };
const faq = (change: object = {}) => ({
  id,
  question: "How many days of leave?",
  answer: "Twenty-five.",
  audiences: ["all"],
  phrasings: [{ text: "leave days", addedBy: "u", addedAt: new Date() }],
  linkedSections: [
    { policyId, sectionId: "0123456789abcdef" },
    { policyId, sectionId: "aaaaaaaaaaaaaaaa" },
  ],
  status: "active",
  mergedInto: null,
  review: null,
  number: 3,
  version: 5,
  ...change,
});
const version = (number: number) => ({
  id: `v${number}`,
  number,
  kind: number === 1 ? "create" : "edit",
  reason: `Reason ${number}`,
  changedBy: "00000000-0000-4000-8000-0000000000a1",
  at: new Date("2026-12-01T10:00:00Z"),
  question: "How many days of leave?",
  answer: `Answer ${number}`,
  audiences: ["all"],
  phrasings: [],
  linkedSections: [],
});

const props = (query: Record<string, unknown> = {}): Props => ({
  params: Promise.resolve({ id }),
  searchParams: Promise.resolve(query),
});
const html = async (page: Page, query: Record<string, unknown> = {}) =>
  renderToStaticMarkup(await page(props(query)));
/** The props of every mocked form of a kind, in order. */
const formProps = (markup: string, name: string) =>
  [...markup.matchAll(new RegExp(`data-form="${name}">([^<]*)</form>`, "g"))].map((match) =>
    JSON.parse(
      match[1]!
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
        .replace(/&#x27;/g, "'"),
    ),
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireHrAccess.mockResolvedValue({ capabilities: caps });
  mocks.listFaqsForHr.mockResolvedValue([]);
  mocks.getFaqForEdit.mockResolvedValue(faq());
  mocks.listFaqVersions.mockResolvedValue([version(3), version(2), version(1)]);
  mocks.listDepartments.mockResolvedValue([{ id: departmentId, code: "PAY", name: "Payroll" }]);
  mocks.listPublishedPolicies.mockResolvedValue([{ id: policyId, slug: "leave", title: "Leave" }]);
  mocks.getPublishedPolicy.mockResolvedValue({
    sections: [{ sectionId: "0123456789abcdef", heading: "Booking", body: "Two weeks." }],
  });
});

describe("every FAQ page", () => {
  it.each([
    ["the list", list],
    ["new", create],
    ["the editor", edit],
    ["the history", history],
  ])("%s reads nothing when the session refuses HR access", async (_, page) => {
    mocks.requireHrAccess.mockRejectedValue(new Error("REDIRECT /access-denied"));
    await expect(page(props())).rejects.toThrow("REDIRECT /access-denied");
    for (const read of [
      mocks.listFaqsForHr,
      mocks.getFaqForEdit,
      mocks.listFaqVersions,
      mocks.listDepartments,
      mocks.listPublishedPolicies,
      mocks.getPublishedPolicy,
    ]) {
      expect(read).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["the editor", edit],
    ["the history", history],
  ])("%s is not found for an FAQ that does not exist", async (_, page) => {
    mocks.getFaqForEdit.mockResolvedValue(null);
    await expect(page(props())).rejects.toThrow("NOT_FOUND");
  });
});

describe("the FAQ list", () => {
  it("has one heading, a link to a new FAQ, and passes only known filters on", async () => {
    const markup = await html(list, { status: "merged", audience: departmentId });
    expect(markup.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(markup).toContain(">FAQ</h1>");
    expect(markup).toContain('href="/admin/faq/new"');
    expect(mocks.listFaqsForHr).toHaveBeenCalledWith(caps, {
      status: "merged",
      audience: departmentId,
    });
    await html(list, { status: "deleted", audience: ["nobody", "all"] });
    expect(mocks.listFaqsForHr).toHaveBeenCalledWith(caps, {
      status: undefined,
      audience: undefined,
    });
  });

  it("links to the review queue with its count", async () => {
    mocks.listFaqsForHr.mockImplementation(async (_caps, filter: { status?: string }) =>
      filter.status === "needs_review" ? [faq(), faq()] : [],
    );
    const markup = await html(list);
    expect(markup).toContain('href="/admin/faq?status=needs_review"');
    expect(markup).toContain("Needs review (2)");
    mocks.listFaqsForHr.mockClear();
    expect(await html(list, { status: "needs_review" })).toContain("Needs review (2)");
    expect(mocks.listFaqsForHr).toHaveBeenCalledTimes(1);
  });
});

describe("the FAQ editor", () => {
  it("starts a new FAQ for everyone, offering departments and published sections", async () => {
    const [props] = formProps(await html(create), "editor");
    expect(props).toMatchObject({
      initial: { audiences: ["all"], phrasings: [], linkedSections: [] },
      departments: [{ value: departmentId, label: "Payroll" }],
      sections: [{ policyId, sectionId: "0123456789abcdef", label: "Leave: Booking" }],
    });
    expect(mocks.getPublishedPolicy).toHaveBeenCalledWith(caps, "leave");
  });

  it("edits the FAQ at its version, labelling a link the policy no longer has as missing", async () => {
    const [props] = formProps(await html(edit), "editor");
    expect(props).toMatchObject({
      id,
      version: 5,
      initial: {
        question: "How many days of leave?",
        phrasings: ["leave days"],
        linkedSections: [
          { policyId, sectionId: "0123456789abcdef", label: "Leave: Booking" },
          { policyId, sectionId: "aaaaaaaaaaaaaaaa", label: null },
        ],
      },
    });
  });

  it("asks for a review of an FAQ marked needs_review, above the editor", async () => {
    mocks.getFaqForEdit.mockResolvedValue(
      faq({
        status: "needs_review",
        review: {
          staleSections: [{ policyId, sectionId: "0123456789abcdef" }],
          flaggedAt: new Date("2026-12-01T10:00:00Z"),
        },
      }),
    );
    const markup = await html(edit);
    expect(markup).toContain("Leave: Booking</li>");
    expect(formProps(markup, "confirm")).toEqual([{ id, version: 5 }]);
    expect(markup.indexOf('data-form="confirm"')).toBeLessThan(
      markup.indexOf('data-form="editor"'),
    );
  });

  it("asks for no review of an active FAQ", async () => {
    const markup = await html(edit);
    expect(formProps(markup, "confirm")).toEqual([]);
    expect(markup).not.toContain("Needs review</h2>");
  });

  it("offers no form for a merged FAQ, and links to where it went", async () => {
    const target = "64b7f0c2a1b2c3d4e5f60799";
    mocks.getFaqForEdit.mockResolvedValue(faq({ status: "merged", mergedInto: target }));
    const markup = await html(edit);
    expect(formProps(markup, "editor")).toEqual([]);
    expect(markup).toContain(`href="/admin/faq/${target}"`);
  });

  it("says Saved. once it has happened", async () => {
    expect(await html(edit, { saved: "1" })).toContain("Saved.");
    expect(await html(edit)).not.toContain('role="status"');
  });
});

describe("the FAQ history", () => {
  it("offers a restore for every version but the current one, at the FAQ's version", async () => {
    const markup = await html(history);
    const forms = formProps(markup, "restore");
    expect(forms).toEqual([
      { id, version: 5, number: 2 },
      { id, version: 5, number: 1 },
    ]);
    expect(markup).toContain("Version 3 (current)");
    expect(markup).toContain("Reason 2");
    expect(mocks.listFaqVersions).toHaveBeenCalledWith(caps, id);
  });

  it("offers no restore for a merged FAQ", async () => {
    mocks.getFaqForEdit.mockResolvedValue(faq({ status: "merged", mergedInto: id }));
    expect(formProps(await html(history), "restore")).toEqual([]);
  });

  it("says Restored. once it has happened", async () => {
    expect(await html(history, { restored: "1" })).toContain("Restored.");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
