import { describe, expect, it } from "vitest";

import { noticePage, noticeSentence, noticeSentences, unreadLabel } from "./notices";

const requestId = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const faqId = "0123456789abcdef01234567";
const suggestionId = "0d9e8f7a-6b5c-4d3e-8f2a-1b0c9d8e7f6a";

describe("where a notice opens", () => {
  it("sends each kind to the current page of what it names", () => {
    expect(noticePage({ kind: "request.waiting", ref: { type: "request", id: requestId } })).toBe(
      `/approvals/${requestId}`,
    );
    for (const kind of [
      "request.moved_to_hr",
      "request.approved",
      "request.rejected",
      "request.closed",
    ]) {
      expect(noticePage({ kind, ref: { type: "request", id: requestId } }), kind).toBe(
        `/requests/${requestId}`,
      );
    }
    expect(noticePage({ kind: "question.answered", ref: { type: "faq", id: faqId } })).toBe(
      `/faq/${faqId}`,
    );
    for (const kind of ["suggestion.approved", "suggestion.rejected"]) {
      expect(noticePage({ kind, ref: { type: "suggestion", id: suggestionId } }), kind).toBe(
        "/questions#my-suggestions",
      );
    }
  });

  it("never sends a waiting request to the requester's page", () => {
    expect(
      noticePage({ kind: "request.waiting", ref: { type: "request", id: requestId } }),
    ).not.toContain("/requests/");
  });

  it("opens nothing when the kind and what it points to don't fit", () => {
    for (const target of [
      { kind: "request.approved", ref: { type: "faq", id: faqId } },
      { kind: "request.waiting", ref: { type: "request", id: "../admin" } },
      { kind: "request.approved", ref: { type: "request", id: `${requestId}/x` } },
      { kind: "question.answered", ref: { type: "faq", id: requestId } },
      { kind: "question.answered", ref: { type: "request", id: faqId } },
      { kind: "suggestion.approved", ref: { type: "suggestion", id: "not-an-id" } },
      { kind: "request.unknown", ref: { type: "request", id: requestId } },
      { kind: "something.new", ref: { type: "faq", id: faqId } },
      { kind: "__proto__", ref: { type: "request", id: requestId } },
    ]) {
      expect(noticePage(target), JSON.stringify(target)).toBeNull();
    }
  });
});

describe("what a notice says", () => {
  // That every kind the notices collection accepts has words is checked beside the migration, in
  // tests/data/notice-words.test.ts.
  it("gives each known kind its own words", () => {
    for (const kind of Object.keys(noticeSentences)) {
      expect(noticeSentence(kind)).toBe(noticeSentences[kind]);
    }
  });

  it("says something plain for a kind this version doesn't know", () => {
    expect(noticeSentence("something.new")).toBe("You have a notice");
    expect(noticeSentence("toString")).toBe("You have a notice");
  });

  it("shows counts past 99 as 99+", () => {
    expect(unreadLabel(0)).toBe("0");
    expect(unreadLabel(99)).toBe("99");
    expect(unreadLabel(100)).toBe("99+");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
