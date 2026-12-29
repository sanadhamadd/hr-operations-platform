import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Field } from "@/lib/forms/fields";

import type { DraftResult } from "./types";

// Each form's state is set by the test, in render order, so a result is shown without posting.
// Each form's state function is kept, so a test can run the steps a browser would. Other state is
// kept across renders in hook order, as React keeps it for a mounted form, until the next test.
type Step = (previous: unknown, form: FormData) => Promise<DraftResult>;
const state = vi.hoisted(() => ({
  queue: [] as unknown[],
  steps: [] as unknown[],
  kept: [] as unknown[],
  hook: 0,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useActionState: (step: unknown) => {
    state.steps.push(step);
    return [state.queue.length > 0 ? state.queue.shift() : null, () => undefined, false];
  },
  useState: (initial: unknown) => {
    const at = state.hook++;
    if (!(at in state.kept)) state.kept[at] = initial;
    return [state.kept[at], (next: unknown) => (state.kept[at] = next)];
  },
}));

const { FormFiller } = await import("./form-filler");
const { DiscardDraft } = await import("./discard-draft");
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
const render = (
  saved: DraftResult | null,
  values = {},
  draft = { version: 3 },
  discarded: DraftResult | null = null,
) => {
  state.queue = [saved, discarded];
  state.hook = 0;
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
  state.steps = [];
  state.kept = [];
});

describe("reading a post", () => {
  const post = (entries: Record<string, string>) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(entries)) form.set(key, value);
    return form;
  };

  it("reads only the form's own fields, by their prefixed keys", () => {
    const { values } = postedAnswers(
      fields,
      post({
        "answer.reason": "Family",
        reason: "not read: no prefix",
        requesterId: "someone",
        "answer.days.start": "2027-01-04",
        "answer.days.end": "2027-01-08",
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
    expect(postedAnswers(fields, post({ "answer.days.start": "2027-01-04" })).halfRanges).toEqual([
      "days",
    ]);
  });

  it("reads a field named like a control from its own answer, not the control", () => {
    const named = [
      { key: "version", label: "Version", type: "text", required: true, maxLength: 9 },
    ];
    const { values } = postedAnswers(
      named as Field[],
      post({ version: "3", "answer.version": "Mine" }),
    );
    expect(values).toEqual({ version: "Mine" });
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
      values: {},
    });
    expect(hidden(html).version).toBe("4");
    expect(html).toContain("Draft saved.");
  });

  it("says a half-filled date range was not saved, beside that field", () => {
    const html = render({
      kind: "saved",
      draft: { version: 4 },
      halfRanges: ["days"],
      values: {},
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

  it("shows the answers just saved, not the page's older ones", () => {
    const html = render(
      { kind: "saved", draft: { version: 4 }, halfRanges: [], values: { reason: "New words" } },
      { reason: "Old words" },
    );
    expect(html).toContain('value="New words"');
    expect(html).not.toContain("Old words");
  });

  it("keeps what the member typed after a refused submit", () => {
    const html = render(
      {
        kind: "invalid",
        problems: { agree: "must_confirm" },
        draft: { version: 5 },
        values: { reason: "Typed <b>again</b>", days: { start: "2027-01-04", end: "" } },
      },
      { reason: "Saved earlier" },
    );
    expect(html).toContain('value="Typed &lt;b&gt;again&lt;/b&gt;"');
    expect(html).toContain('value="2027-01-04"');
    expect(html).not.toContain("Saved earlier");
    const busy = render({ kind: "busy", draft: { version: 5 }, values: { reason: "Kept" } });
    expect(busy).toContain('value="Kept"');
  });

  it("keeps the last saved version through a refused save, so the next save is no conflict", async () => {
    render(null);
    const step = state.steps[0] as Step;
    const posted = new FormData();
    posted.set("answer.reason", "Typed");
    action.mockResolvedValueOnce({
      kind: "saved",
      draft: { version: 4 },
      halfRanges: [],
      values: { reason: "Typed" },
    });
    const first = await step(null, posted);
    for (const refused of [
      { kind: "busy" },
      { kind: "unavailable" },
      { kind: "conflict" },
      { kind: "invalid", problems: { reason: "markup" } },
    ] as DraftResult[]) {
      action.mockResolvedValueOnce(refused);
      const second = await step(first, posted);
      expect(second).toMatchObject({ kind: refused.kind, draft: { version: 4 } });
      expect(hidden(render(second)).version).toBe("4");
      // A refusal that couldn't read the post still shows what was typed.
      expect(render(second, { reason: "Old" })).toContain('value="Typed"');
    }
  });

  it("says only what is known after an outage: maybe not saved, or saved and maybe sent", () => {
    const unsaved = render({ kind: "unavailable", values: { reason: "Kept" } });
    expect(unsaved).toContain("Your answers may not have been saved.");
    expect(unsaved).toContain('value="Kept"');
    expect(unsaved).not.toMatch(/couldn(&#x27;|')t be saved/);
    const unsent = render({
      kind: "unconfirmed",
      draft: { version: 5 },
      values: { reason: "Kept" },
    });
    expect(unsent).toContain("Your answers are saved, but your request may not have been sent.");
    expect(unsent).toContain("Check your requests before you send it again.");
  });

  it("says a discard cut off by an outage may not have removed the draft, on either page", () => {
    const words = "The draft may not have been discarded. Reload the page to see whether it";
    const filler = render(null, {}, { version: 3 }, { kind: "unavailable" });
    expect(filler).toContain(words);
    expect(filler).not.toContain("may not have been saved");
    state.queue = [{ kind: "unavailable" }];
    const listed = renderToStaticMarkup(
      <DiscardDraft formId="f" version={2} label="Discard the leave draft" action={action} />,
    );
    expect(listed).toContain(words);
    expect(listed).not.toMatch(/couldn(&#x27;|')t be discarded/);
  });

  it("shows the answer to a save or submit made after a refused discard, not the discard's", () => {
    const refused: DraftResult = { kind: "unavailable" };
    for (const later of [
      { kind: "invalid", problems: { reason: "required" }, values: { reason: "" } },
      { kind: "conflict", values: { reason: "Typed" } },
      { kind: "saved", draft: { version: 4 }, halfRanges: [], values: { reason: "Typed" } },
    ] as DraftResult[]) {
      state.kept = [];
      render(null);
      expect(render(null, {}, { version: 3 }, refused)).toContain("may not have been discarded");
      const html = render(later, {}, { version: 3 }, refused);
      expect(html, later.kind).not.toContain("may not have been discarded");
      if (later.kind === "invalid") expect(html).toContain(problemWords.required);
      if (later.kind === "conflict") expect(html).toContain("changed in another window");
      if (later.kind === "saved") expect(html).toContain("Draft saved.");
    }
  });

  it("shows a discard refused after a save, and the next save's answer after that", () => {
    const first: DraftResult = {
      kind: "saved",
      draft: { version: 4 },
      halfRanges: [],
      values: { reason: "Typed" },
    };
    const refused: DraftResult = { kind: "busy" };
    render(first);
    const discardedLast = render(first, {}, { version: 3 }, refused);
    expect(discardedLast).toContain("Many changes are being made at once.");
    expect(discardedLast).not.toContain("Draft saved.");
    // Rendering again with nothing new keeps the discard's answer.
    expect(render(first, {}, { version: 3 }, refused)).toContain("Many changes");
    const next = render({ ...first, draft: { version: 5 } }, {}, { version: 3 }, refused);
    expect(next).toContain("Draft saved.");
    expect(next).not.toContain("Many changes");
  });

  it("starts from the page's version when nothing has been saved yet", async () => {
    render(null);
    action.mockResolvedValueOnce({ kind: "busy" });
    const result = await (state.steps[0] as Step)(null, new FormData());
    expect(result).not.toHaveProperty("draft");
    expect(hidden(render(result)).version).toBe("3");
  });

  it("posts every answer under answer.<key>", () => {
    const html = render(null);
    expect(html).toContain('name="answer.reason"');
    expect(html).toContain('name="answer.days.start"');
    expect(html).toContain('name="answer.days.end"');
    expect(html).toContain('name="answer.agree"');
    expect(html).not.toMatch(/name="(reason|days\.start|agree)"/);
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
