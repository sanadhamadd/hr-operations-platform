import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireHrAccess: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
  questionGroups: vi.fn(),
  listFaqsForHr: vi.fn(),
  getFaqForEdit: vi.fn(),
  listLinkableForms: vi.fn(),
  listDepartments: vi.fn(),
  listPublishedPolicies: vi.fn(),
  getPublishedPolicy: vi.fn(),
}));

vi.mock("server-only", () => ({}));
// The data layer's outage, which the real orUnavailable checks for; nothing else counts as one.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));
vi.mock("@/lib/data/internal/policy", () => outage);
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));
vi.mock("@/lib/auth/session", () => ({
  requireHrAccess: mocks.requireHrAccess,
  sensitiveChangeFreshSeconds: 300,
}));
vi.mock("@/lib/data/access/questions", () => ({ questionGroups: mocks.questionGroups }));
vi.mock("@/lib/data/access/faqs", () => ({
  listFaqsForHr: mocks.listFaqsForHr,
  getFaqForEdit: mocks.getFaqForEdit,
  listLinkableForms: mocks.listLinkableForms,
}));
vi.mock("@/lib/data/access/org", () => ({ listDepartments: mocks.listDepartments }));
vi.mock("@/lib/data/access/policies", () => ({
  listPublishedPolicies: mocks.listPublishedPolicies,
  getPublishedPolicy: mocks.getPublishedPolicy,
}));
// The editor is a client component tested on its own; here it renders what it was given.
const editor = vi.hoisted(() => ({
  FaqEditor: (props: object) => <form data-form="editor">{JSON.stringify(props)}</form>,
}));
vi.mock("@/components/faq/faq-forms", () => editor);

type Page = (props: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, unknown>>;
}) => Promise<ReactElement>;
const page = (await import("./page")).default as Page;

const groupId = "3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c";
const faqId = "64b7f0c2a1b2c3d4e5f60710";
const caps = { isHr: true };
const freshCode = (ago = 10) => ({ aal: "aal2", freshTotpAt: Date.now() / 1000 - ago });
const group = (change: object = {}) => ({
  id: groupId,
  state: "open",
  count: 7,
  countBand: "5_to_9",
  representative: "Can I carry leave over?",
  ...change,
});
const faq = (change: object = {}) => ({
  id: faqId,
  question: "How many days of leave?",
  answer: "Twenty-five.",
  audiences: ["all"],
  phrasings: [{ text: "leave days", addedBy: "u", addedAt: new Date() }],
  linkedSections: [],
  status: "active",
  linkedForm: null,
  number: 3,
  version: 5,
  ...change,
});

const element = (query: Record<string, unknown> = {}, id = groupId) =>
  page({ params: Promise.resolve({ id }), searchParams: Promise.resolve(query) });
const html = async (query: Record<string, unknown> = {}, id = groupId) =>
  renderToStaticMarkup(await element(query, id));

/**
 * Where the editor sits in the page's tree, as React places it: the index of each child slot on
 * the way down (an empty slot still counts), and its key. React keeps the same editor, and what
 * was typed into it, only while both stay the same.
 */
function editorPlace(tree: ReactElement): { path: number[]; key: string | null } | null {
  const walk = (node: unknown, path: number[]): { path: number[]; key: string | null } | null => {
    if (Array.isArray(node)) {
      for (const [at, child] of node.entries()) {
        const found = walk(child, [...path, at]);
        if (found) return found;
      }
      return null;
    }
    if (typeof node !== "object" || node === null || !("props" in node)) return null;
    const el = node as ReactElement<{ children?: unknown }>;
    if (el.type === editor.FaqEditor) return { path, key: el.key };
    return walk(el.props.children, path);
  };
  return walk(tree, []);
}
const editorProps = (markup: string) => {
  const match = /data-form="editor">([^<]*)<\/form>/.exec(markup);
  return match
    ? (JSON.parse(
        match[1]!
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, "&")
          .replace(/&#x27;/g, "'"),
      ) as Record<string, unknown>)
    : null;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireHrAccess.mockResolvedValue({ capabilities: caps, assurance: freshCode() });
  mocks.questionGroups.mockResolvedValue([group()]);
  mocks.listFaqsForHr.mockResolvedValue([
    { id: faqId, question: "How many days of leave?", status: "active" },
    { id: "64b7f0c2a1b2c3d4e5f60799", question: "Old merged one", status: "merged" },
  ]);
  mocks.getFaqForEdit.mockResolvedValue(faq());
  mocks.listLinkableForms.mockResolvedValue([]);
  mocks.listDepartments.mockResolvedValue([]);
  mocks.listPublishedPolicies.mockResolvedValue([]);
});

describe("answering a question group with an FAQ", () => {
  it("reads the one group by its id through the inbox's reader, with its words and size", async () => {
    const markup = await html();
    expect(mocks.questionGroups).toHaveBeenCalledWith(caps, { id: groupId });
    expect(markup).toContain("Can I carry leave over?");
    expect(markup).toContain("7 people asked.");
  });

  it("shows no count for a group under five", async () => {
    mocks.questionGroups.mockResolvedValue([group({ count: null, countBand: "under_5" })]);
    const markup = await html();
    expect(markup).toContain("Fewer than five people asked.");
    expect(markup).not.toMatch(/\b[1-4] (people|person)/);
  });

  it("binds the editor to the group: open, the code's age and where to enter one", async () => {
    const props = editorProps(await html())!;
    expect(props.group).toEqual({
      id: groupId,
      open: true,
      fresh: true,
      codeLink: `/auth/two-factor?reason=fresh&returnTo=${encodeURIComponent(`/admin/questions/${groupId}/answer`)}`,
    });
    expect(props.id).toBeUndefined();
    expect((props.initial as { audiences: string[] }).audiences).toEqual([]);

    mocks.requireHrAccess.mockResolvedValue({ capabilities: caps, assurance: freshCode(301) });
    const stale = await html();
    expect(editorProps(stale)!.group).toMatchObject({ open: true, fresh: false });
    // Choosing an FAQ reloads the page, so it is offered only with a recent code.
    expect(stale).not.toContain("Which FAQ answers it");
    mocks.requireHrAccess.mockResolvedValue({ capabilities: caps, assurance: undefined });
    expect(editorProps(await html())!.group).toMatchObject({ fresh: false });
  });

  it("opens a chosen FAQ at its current version, and offers only FAQs that can change", async () => {
    const markup = await html({ faq: faqId });
    expect(mocks.getFaqForEdit).toHaveBeenCalledWith(caps, faqId);
    expect(editorProps(markup)).toMatchObject({ id: faqId, version: 5 });
    expect(markup).toContain(`<option value="${faqId}" selected="">`);
    expect(markup).not.toContain("Old merged one");
  });

  it("falls back to a new FAQ when the chosen one is merged or missing, and says so", async () => {
    mocks.getFaqForEdit.mockResolvedValue(faq({ status: "merged" }));
    const merged = await html({ faq: faqId });
    expect(editorProps(merged)!.id).toBeUndefined();
    expect(merged).toContain("can&#x27;t be changed here");
    mocks.getFaqForEdit.mockResolvedValue(null);
    expect(editorProps(await html({ faq: faqId }))!.id).toBeUndefined();
  });

  it("says a resolved group is resolved, with the editor still bound and no choice of FAQ", async () => {
    mocks.questionGroups.mockResolvedValue([group({ state: "resolved" })]);
    const markup = await html({ faq: faqId });
    expect(markup).toContain("This question group is resolved.");
    expect(markup).toContain('href="/admin/inbox"');
    expect(markup).not.toContain("Which FAQ answers it");
    expect(editorProps(markup)).toMatchObject({ group: { open: false }, id: faqId });
  });

  it("keeps the same editor in the same place when a reload finds the group resolved, the code stale or the FAQ edited", async () => {
    for (const query of [{}, { faq: faqId }]) {
      const before = editorPlace(await element(query));
      expect(before).not.toBeNull();
      for (const change of [
        () => mocks.questionGroups.mockResolvedValue([group({ state: "resolved" })]),
        () =>
          mocks.requireHrAccess.mockResolvedValue({
            capabilities: caps,
            assurance: freshCode(301),
          }),
        () => mocks.getFaqForEdit.mockResolvedValue(faq({ version: 6, number: 4 })),
        () => mocks.questionGroups.mockResolvedValue([group({ count: 9, representative: null })]),
      ]) {
        change();
        expect(editorPlace(await element(query))).toEqual(before);
      }
      mocks.questionGroups.mockResolvedValue([group()]);
      mocks.requireHrAccess.mockResolvedValue({ capabilities: caps, assurance: freshCode() });
      mocks.getFaqForEdit.mockResolvedValue(faq());
    }
  });

  it("refuses an id that isn't a group's, and one that names no group", async () => {
    await expect(html({}, "not-a-group")).rejects.toThrow("NOT_FOUND");
    expect(mocks.questionGroups).not.toHaveBeenCalled();
    mocks.questionGroups.mockResolvedValue([]);
    await expect(html()).rejects.toThrow("NOT_FOUND");
  });

  it("says the page can't be shown when the group or the lists can't be read", async () => {
    mocks.questionGroups.mockRejectedValueOnce(new outage.DataUnavailable("down"));
    expect(editorProps(await html())).toBeNull();
    mocks.listDepartments.mockRejectedValueOnce(new outage.DataUnavailable("down"));
    expect(editorProps(await html())).toBeNull();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
