import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { suggestionLimits } from "@/lib/data/internal/migrations/0029-suggestions-and-access-events";
import {
  dailySuggestionLimit,
  waitingSuggestionLimit,
} from "@/lib/data/internal/privileged/suggestion-service";

import { suggestWords } from "@/components/faq/suggestion-results";
import { rejectNoteLimit } from "@/components/suggestions/reject-suggestion-results";

/*
 * The suggestion form's words and field limits name the suggestion service's own limits. They run
 * in the browser, which may not load the service, so this test (here, where the data modules may
 * be imported) holds them to the exported numbers: a changed limit fails until the form says it.
 */

const spelled: Record<number, string> = { 5: "five", 10: "ten" };
const thousands = (n: number) => n.toLocaleString("en-GB");

describe("the suggestion refusal words", () => {
  it("name the reason and wording limits the service and the database enforce", () => {
    expect(suggestWords.invalid_input).toContain(`up to ${thousands(suggestionLimits.reason)}`);
    expect(suggestWords.invalid_input).toContain(`up to ${thousands(suggestionLimits.wording)}`);
  });

  it("are the form's field limits", () => {
    const form = readFileSync(join(process.cwd(), "src/components/faq/suggest-change.tsx"), "utf8");
    expect(form).toContain(`maxLength={${suggestionLimits.reason}}`);
    expect(form).toContain(`maxLength={${suggestionLimits.wording}}`);
  });

  it("hold HR's reject note to the note limit the database enforces", () => {
    expect(rejectNoteLimit).toBe(suggestionLimits.decisionNote);
  });

  it("name the daily and waiting limits the service counts", () => {
    expect(suggestWords.daily_limit).toContain(`today's ${spelled[dailySuggestionLimit]}`);
    expect(suggestWords.waiting_limit).toContain(`${spelled[waitingSuggestionLimit]} suggestions`);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
