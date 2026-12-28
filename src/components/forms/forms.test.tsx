import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Field } from "@/lib/forms/fields";

import type { DraftResult } from "./types";

// Each form's state is set by the test, in render order, so a result is shown without posting.
const state = vi.hoisted(() => ({ queue: [] as unknown[] }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useActionState: () => [
    state.queue.length > 0 ? state.queue.shift() : null,
    () => undefined,
    false,
  ],
}));

const { FormFiller } = await import("./form-filler");
const { postedAnswers, problemWords } = await import("./posted");

const fields: Field[] = [
  { key: "reason", label: "Reason", type: "text", required: true, maxLength: 200 },
  {
    key: "days",
    label: "Days off",
    type: "dateRange",
    required: true,
    minDaysAhead: 0,
    maxDaysAhead: 365,
    maxSpanDays: 30,
  },
  { key: "agree", label: "I agree", type: "checkbox", required: true },
];

const action = vi.fn();
const render = (saved: DraftResult | null, values = {}, draft = { version: 3 }) => {
  state.queue = [saved, null];
  return renderToStaticMarkup(
    <FormFiller
      formId="507f1f77bcf86cd799439011"
      slug="leave"
      formVersionId="507f1f77bcf86cd799439012"
      fields={fields}
      values={values}
      draft={draft}
      action={action}
      discardAction={action}
    />,
  );
};
const hidden = (html: string) =>
  Object.fromEntries(
    [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map(([, n, v]) => [
      n,
      v,
    ]),
  );

beforeEach(() => {
  state.queue = [];
});

describe("reading a post", () => {
  const post = (entries: Record<string, string>) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(entries)) form.set(key, value);
    return form;
  };

  it("reads only the form's own fields, by their keys", () => {
    const { values } = postedAnswers(
      fields,
      post({
        reason: "Family",
        requesterId: "someone",
        "days.start": "2027-01-04",
        "days.end": "2027-01-08",
      }),
    );
    expect(values).toEqual({
      reason: "Family",
      days: { start: "2027-01-04", end: "2027-01-08" },
      agree: false,
    });
  });

  it("leaves an empty range out, and names a range with one day as half filled", () => {
    expect(postedAnswers(fields, post({})).halfRanges).toEqual([]);
    expect(postedAnswers(fields, post({})).values).not.toHaveProperty("days");
    expect(postedAnswers(fields, post({ "days.start": "2027-01-04" })).halfRanges).toEqual([
      "days",
    ]);
  });

  it("has words for every problem, none repeating an answer", () => {
    for (const words of Object.values(problemWords)) expect(words).not.toMatch(/\{|\$/);
  });
});

describe("the form", () => {
  it("posts the slug, form version and the draft version the page last saw", () => {
    const html = render(null);
    expect(hidden(html)).toMatchObject({
      slug: "leave",
      formVersionId: "507f1f77bcf86cd799439012",
      version: "3",
    });
  });

  it("keeps the newer draft version after a save", () => {
    const html = render({
      kind: "saved",
      draft: { version: 4 },
      halfRanges: [],
    });
    expect(hidden(html).version).toBe("4");
    expect(html).toContain("Draft saved.");
  });

  it("says a half-filled date range was not saved, beside that field", () => {
    const html = render({
      kind: "saved",
      draft: { version: 4 },
      halfRanges: ["days"],
    });
    expect(html).toContain('id="error-days"');
    expect(html).toContain("These dates were not saved");
  });

  it("shows each problem beside its field, and a refused submit keeps the saved version", () => {
    const html = render({
      kind: "invalid",
      problems: { reason: "markup", agree: "must_confirm" },
      draft: { version: 5 },
    });
    expect(html).toContain(problemWords.markup);
    expect(html).toContain(problemWords.must_confirm);
    expect(hidden(html).version).toBe("5");
  });

  it("shows saved answers as values, never as markup", () => {
    const html = render(null, { reason: '<img src=x onerror="alert(1)">' });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("offers Discard only when there is a draft", () => {
    expect(render(null)).toContain("Discard draft");
    state.queue = [];
    const none = renderToStaticMarkup(
      <FormFiller
        formId="507f1f77bcf86cd799439011"
        slug="leave"
        formVersionId="507f1f77bcf86cd799439012"
        fields={fields}
        values={{}}
        draft={null}
        action={action}
        discardAction={action}
      />,
    );
    expect(none).not.toContain("Discard draft");
    expect(hidden(none).version).toBe("");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
