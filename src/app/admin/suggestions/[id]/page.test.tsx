import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireHrAccess: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
  openSuggestion: vi.fn(),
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
vi.mock("@/lib/data/access/suggestions", () => ({ openSuggestion: mocks.openSuggestion }));
// The form is a client component tested on its own; here it renders what it was given.
const forms = vi.hoisted(() => ({
  RejectSuggestionForm: (props: object) => <form data-form="reject">{JSON.stringify(props)}</form>,
}));
vi.mock("@/components/suggestions/reject-suggestion-form", () => ({
  RejectSuggestionForm: forms.RejectSuggestionForm,
}));

const { mergedNotice, staleSuggestionWords, wordsHiddenNotice } =
  await import("@/components/suggestions/suggestion-words");
type Page = (props: { params: Promise<{ id: string }> }) => Promise<ReactElement>;
const page = (await import("./page")).default as Page;

/*
 * HR's page for one FAQ suggestion: the employee's words beside the FAQ now, through the one read
 * that records the opening; each state's words from the stale-pages table; and the reject form,
 * bound to the suggestion's state and HR's code, kept in one place whatever a reload finds.
 */

const suggestionId = "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";
const faqId = "64b7f0c2a1b2c3d4e5f60710";
const senderId = "65a1b2c3d4e5f60718293a4b";
const caps = { isHr: true };
const freshCode = (ago = 10) => ({ aal: "aal2", freshTotpAt: Date.now() / 1000 - ago });
const codeLink = `/auth/two-factor?reason=fresh&returnTo=${encodeURIComponent(`/admin/suggestions/${suggestionId}`)}`;
const suggestion = (change: object = {}) => ({
  id: suggestionId,
  faqId,
  faqVersionNumber: 4,
  state: "pending",
  createdAt: new Date("2026-12-01T09:00:00Z"),
  expiresAt: new Date("2027-03-01T09:00:00Z"),
  suggester: { personId: senderId, name: { given: "Rana", family: "Haddad" } },
  faq: {
    id: faqId,
    question: "How many days of leave?",
    answer: "Twenty-five.",
    version: 5,
    number: 6,
  },
  text: {
    reason: "The <b>carry-over</b> limit changed.",
    wording: "Twenty-five, and up to five carried over.",
    decisionNote: null,
  },
  textHidden: null,
  ...change,
});
const element = (id = suggestionId) => page({ params: Promise.resolve({ id }) });
const html = async (id = suggestionId) => renderToStaticMarkup(await element(id));
const propsOf = (markup: string, form: "reject") => {
  const match = new RegExp(`data-form="${form}">([^<]*)</form>`).exec(markup);
  return match
    ? (JSON.parse(
        match[1]!
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, "&")
          .replace(/&#x27;/g, "'"),
      ) as Record<string, unknown>)
    : null;
};

/** Where a form sits in the page's tree: the child slots on the way down, and its key. */
function placeOf(tree: ReactElement, type: unknown): { path: number[]; key: string | null } | null {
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
    if (el.type === type) return { path, key: el.key };
    return walk(el.props.children, path);
  };
  return walk(tree, []);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireHrAccess.mockResolvedValue({ capabilities: caps, assurance: freshCode() });
  mocks.openSuggestion.mockResolvedValue(suggestion());
});

describe("an FAQ suggestion for HR to decide", () => {
  it("opens the words only through openSuggestion, beside the FAQ as it is now", async () => {
    const markup = await html();
    expect(mocks.openSuggestion).toHaveBeenCalledExactlyOnceWith(caps, suggestionId);
    expect(markup).toContain("From Rana Haddad");
    // The employee's words are text, never markup.
    expect(markup).toContain("The &lt;b&gt;carry-over&lt;/b&gt; limit changed.");
    expect(markup).toContain("Twenty-five, and up to five carried over.");
    expect(markup).toContain("How many days of leave?");
    expect(markup).toContain("The employee saw version 4; it is now version 6.");
    expect(markup).not.toContain(senderId);
  });

  it("binds the reject form to the waiting suggestion and HR's code", async () => {
    const markup = await html();
    const bound = { id: suggestionId, standing: "waiting", hidden: false, fresh: true, codeLink };
    expect(propsOf(markup, "reject")).toEqual({ suggestion: bound });
    expect(markup).toContain("Rejecting tells the employee, with your note.");
    // Nothing yet offers approving, and nothing links to a way to.
    expect(markup).not.toMatch(/approv/i);
    mocks.requireHrAccess.mockResolvedValue({ capabilities: caps, assurance: freshCode(600) });
    expect(propsOf(await html(), "reject")).toEqual({ suggestion: { ...bound, fresh: false } });
  });

  it("compares the content number, never the editing version a confirm or merge moves", async () => {
    // Confirmed since: the editing version is ahead, the content is what the employee saw.
    mocks.openSuggestion.mockResolvedValue(
      suggestion({
        faq: {
          id: faqId,
          question: "How many days of leave?",
          answer: "Twenty-five.",
          version: 7,
          number: 4,
        },
      }),
    );
    const markup = await html();
    expect(markup).toContain("The FAQ hasn&#x27;t changed since the employee saw it.");
    expect(markup).not.toContain("version 7");
    expect(markup).not.toContain("saw version");
  });

  it("says when no wording was offered", async () => {
    mocks.openSuggestion.mockResolvedValue(
      suggestion({ text: { reason: "Out of date.", wording: null, decisionNote: null } }),
    );
    expect(await html()).toContain("No wording offered.");
  });

  it("shows a withdrawn suggestion as the sentence alone: no sender, no words", async () => {
    mocks.openSuggestion.mockResolvedValue(
      suggestion({ state: "withdrawn", suggester: null, text: null }),
    );
    const markup = await html();
    expect(markup).toContain(staleSuggestionWords.withdrawn);
    expect(markup).not.toContain("From ");
    expect(markup).not.toContain("Rejecting tells");
    expect(propsOf(markup, "reject")).toMatchObject({ suggestion: { standing: "withdrawn" } });
  });

  it("hides the words with the reason while recording is down, and offers no decision", async () => {
    mocks.openSuggestion.mockResolvedValue(
      suggestion({ text: null, textHidden: "recording_down" }),
    );
    const markup = await html();
    expect(markup).toContain(wordsHiddenNotice.replace(/'/g, "&#x27;"));
    expect(markup).not.toContain("carry-over");
    expect(markup).not.toContain("Rejecting tells");
    expect(propsOf(markup, "reject")).toMatchObject({ suggestion: { hidden: true } });
  });

  it("shows a merged FAQ's survivor against the suggestion, and says so", async () => {
    const survivor = "64b7f0c2a1b2c3d4e5f60799";
    mocks.openSuggestion.mockResolvedValue(
      suggestion({
        faq: { id: survivor, question: "Leave", answer: "See policy.", version: 2, number: 2 },
      }),
    );
    const markup = await html();
    expect(markup).toContain(mergedNotice);
    // The numbers belong to different FAQs: no version line, only the merged notice.
    expect(markup).not.toContain("saw version");
    expect(markup).not.toContain("hasn&#x27;t changed");
    expect(markup).toContain(`href="/admin/faq/${survivor}"`);
  });

  it("still offers rejecting when no published FAQ is left", async () => {
    mocks.openSuggestion.mockResolvedValue(suggestion({ faq: null }));
    const markup = await html();
    expect(markup).toContain("No published FAQ is left for this suggestion.");
    expect(propsOf(markup, "reject")).not.toBeNull();
  });

  it("says how a decided or expired suggestion stands, with HR's note when rejected", async () => {
    mocks.openSuggestion.mockResolvedValue(
      suggestion({
        state: "rejected",
        text: { reason: "Out of date.", wording: null, decisionNote: "Already covered." },
      }),
    );
    let markup = await html();
    expect(markup).toContain("Rejected.");
    expect(markup).toContain("Already covered.");
    expect(propsOf(markup, "reject")).toMatchObject({ suggestion: { standing: "decided" } });
    expect(markup).not.toContain("Rejecting tells");
    mocks.openSuggestion.mockResolvedValue(suggestion({ state: "approved" }));
    expect(await html()).toContain("Approved.");
    mocks.openSuggestion.mockResolvedValue(suggestion({ state: "expired", text: null }));
    markup = await html();
    expect(markup).toContain(staleSuggestionWords.expired.replace(/'/g, "&#x27;"));
    expect(propsOf(markup, "reject")).toMatchObject({ suggestion: { standing: "expired" } });
    expect(markup).not.toContain("Rejecting tells");
  });

  it("names an anonymised sender by the label, never an id", async () => {
    mocks.openSuggestion.mockResolvedValue(
      suggestion({ suggester: { personId: senderId, name: null } }),
    );
    const markup = await html();
    expect(markup).toContain("From Anonymised record");
    expect(markup).not.toContain(senderId);
  });

  it("keeps the form in the same place and key whatever a reload finds", async () => {
    const places = async () => placeOf(await element(), forms.RejectSuggestionForm);
    const first = await places();
    expect(first).toEqual({ path: expect.any(Array), key: suggestionId });
    for (const change of [
      { state: "approved" },
      { state: "withdrawn", suggester: null, text: null },
      { state: "expired", text: null },
      { text: null, textHidden: "recording_down" },
    ]) {
      mocks.openSuggestion.mockResolvedValue(suggestion(change));
      expect(await places(), JSON.stringify(change)).toEqual(first);
    }
  });

  it("is a 404 for a malformed or missing suggestion, and says when records can't be read", async () => {
    await expect(element("../people")).rejects.toThrow("NOT_FOUND");
    expect(mocks.openSuggestion).not.toHaveBeenCalled();
    mocks.openSuggestion.mockResolvedValue(null);
    await expect(element()).rejects.toThrow("NOT_FOUND");
    mocks.openSuggestion.mockRejectedValue(new outage.DataUnavailable("down"));
    expect(await html()).toContain("The records can&#x27;t be reached just now.");
    // Any other failure is a bug, and shows.
    mocks.openSuggestion.mockRejectedValue(new TypeError("bug"));
    await expect(element()).rejects.toBeInstanceOf(TypeError);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
