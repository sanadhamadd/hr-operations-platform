import { describe, expect, it } from "vitest";

import { notificationKinds } from "@/lib/data/internal/migrations/0027-notifications";
import { noticePage, noticeSentences } from "@/lib/notices";

/*
 * Every kind the notices collection accepts has fixed words and a page, so a new kind can't be
 * stored without them.
 */
describe("the words and pages of every notice kind", () => {
  it("has words for every kind the collection accepts, and for no other", () => {
    expect(Object.keys(noticeSentences).sort()).toEqual([...notificationKinds].sort());
  });

  it("opens a page for every kind, given what that kind points to", () => {
    const refFor = (kind: string) =>
      kind.startsWith("request.")
        ? { type: "request", id: "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b" }
        : kind === "question.answered"
          ? { type: "faq", id: "0123456789abcdef01234567" }
          : { type: "suggestion", id: "0d9e8f7a-6b5c-4d3e-8f2a-1b0c9d8e7f6a" };
    for (const kind of notificationKinds) {
      expect(noticePage({ kind, ref: refFor(kind) }), kind).not.toBeNull();
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
