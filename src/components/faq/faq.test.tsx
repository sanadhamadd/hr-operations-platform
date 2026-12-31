import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FaqActionResult } from "@/app/admin/faq/actions";

// The form state is set by each test, so a result can be rendered without posting anything.
const state = vi.hoisted(() => ({ result: null as unknown, pending: false }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useActionState: () => [state.result, () => undefined, state.pending],
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("@/app/admin/faq/actions", () => ({
  answerGroupAction: vi.fn(),
  createFaqAction: vi.fn(),
  editFaqAction: vi.fn(),
  restoreFaqAction: vi.fn(),
  confirmFaqAction: vi.fn(),
  mergeFaqAction: vi.fn(),
  splitFaqAction: vi.fn(),
}));

const {
  ConfirmReviewForm,
  FaqEditor,
  formChoices,
  listFields,
  MergeForm,
  reachWords,
  RestoreForm,
  SplitForm,
  toggled,
  withLink,
} = await import("./faq-forms");
const { FaqResult } = await import("./faq-result");
const { FaqTable, ReviewNotice, TextDiff, VersionEntry } = await import("./faq-views");
const { lineDiff } = await import("./diff");
const { audienceWord, inactiveForm, noForm } = await import("./labels");

const id = "64b7f0c2a1b2c3d4e5f60710";
const policyId = "64b7f0c2a1b2c3d4e5f60720";
const departmentId = "64b7f0c2a1b2c3d4e5f60730";
const departments = [{ value: departmentId, label: "Payroll" }];
const sections = [
  { policyId, sectionId: "0123456789abcdef", label: "Leave: Booking" },
  { policyId, sectionId: "fedcba9876543210", label: "Leave: Carry-over" },
];
const initial = {
  question: "How many days of leave?",
  answer: "Twenty-five.",
  audiences: ["all", departmentId],
  phrasings: ["leave days"],
  linkedSections: [{ ...sections[0]! }, { policyId, sectionId: "aaaaaaaaaaaaaaaa", label: null }],
  linkedForm: null as string | null,
};
const formId = "64b7f0c2a1b2c3d4e5f60740";
const forms = [{ value: formId, label: "Request <b>equipment</b>" }];
const chosenForm = (html: string) =>
  /<select id="faq-form" name="linkedForm"[^>]*>([\s\S]*?)<\/select>/
    .exec(html)![1]!
    .match(/<option value="([^"]+)" selected="">/)?.[1];

/** The names of the fields a form posts. */
const namesIn = (html: string) =>
  [...html.matchAll(/<(?:input|textarea|select)[^>]*\sname="([^"]+)"/g)]
    .map((match) => match[1])
    .sort();
const decode = (value: string) =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&#x27;/g, "'");
const hidden = (html: string, name: string) =>
  JSON.parse(decode(new RegExp(`name="${name}" value="([^"]*)"`).exec(html)![1]!));

beforeEach(() => {
  state.result = null;
  state.pending = false;
});

describe("the FAQ editor", () => {
  it("posts exactly the fields create and edit read", () => {
    const create = renderToStaticMarkup(
      <FaqEditor forms={forms} initial={initial} departments={departments} sections={sections} />,
    );
    expect(namesIn(create)).toEqual(
      ["answer", "audiences", "linkedForm", "linkedSections", "phrasings", "question"].sort(),
    );
    expect(create).toContain('data-action="createFaq"');
    const edit = renderToStaticMarkup(
      <FaqEditor
        forms={forms}
        id={id}
        version={4}
        initial={initial}
        departments={departments}
        sections={sections}
      />,
    );
    expect(namesIn(edit)).toEqual(
      [
        "answer",
        "audiences",
        "id",
        "linkedForm",
        "linkedSections",
        "phrasings",
        "question",
        "reason",
        "version",
      ].sort(),
    );
    expect(edit).toContain('name="version" value="4"');
  });

  it("starts from the FAQ's content, posting its lists as JSON without labels", () => {
    const html = renderToStaticMarkup(
      <FaqEditor
        forms={forms}
        id={id}
        version={4}
        initial={initial}
        departments={departments}
        sections={sections}
      />,
    );
    expect(hidden(html, "audiences")).toEqual(["all", departmentId]);
    expect(hidden(html, "phrasings")).toEqual(["leave days"]);
    expect(hidden(html, "linkedSections")).toEqual([
      { policyId, sectionId: "0123456789abcdef" },
      { policyId, sectionId: "aaaaaaaaaaaaaaaa" },
    ]);
    expect(html).toMatch(/<input type="checkbox" checked=""\/> Payroll/);
    expect(html).toMatch(/<input type="checkbox"\/> Managers/);
  });

  it("shows a linked section the published policy no longer has, rather than hiding it", () => {
    const html = renderToStaticMarkup(
      <FaqEditor
        forms={forms}
        id={id}
        version={4}
        initial={initial}
        departments={departments}
        sections={sections}
      />,
    );
    expect(html).toContain("Leave: Booking");
    expect(html).toContain("No longer in the published policy");
    expect(html).toContain('aria-label="Remove linked section 2"');
  });

  it("offers no form first and the active forms by name, as text, starting from the FAQ's link", () => {
    expect(formChoices(forms, null)).toEqual([{ value: noForm, label: "No form" }, ...forms]);
    const none = renderToStaticMarkup(
      <FaqEditor forms={forms} initial={initial} departments={departments} sections={sections} />,
    );
    expect(chosenForm(none)).toBe(noForm);
    expect(none).toContain("Request &lt;b&gt;equipment&lt;/b&gt;");
    const linked = renderToStaticMarkup(
      <FaqEditor
        forms={forms}
        id={id}
        version={4}
        initial={{ ...initial, linkedForm: formId }}
        departments={departments}
        sections={sections}
      />,
    );
    expect(chosenForm(linked)).toBe(formId);
  });

  it("keeps a linked retired form as a choice, saying to choose another or clear it", () => {
    const retired = "64b7f0c2a1b2c3d4e5f60741";
    expect(formChoices(forms, retired)).toEqual([
      { value: noForm, label: "No form" },
      { value: retired, label: inactiveForm },
      ...forms,
    ]);
    const html = renderToStaticMarkup(
      <FaqEditor
        forms={forms}
        id={id}
        version={4}
        initial={{ ...initial, linkedForm: retired }}
        departments={departments}
        sections={sections}
      />,
    );
    expect(chosenForm(html)).toBe(retired);
    expect(html).toContain("Retired form, not shown to members: choose another or No form");
  });

  it("names the chosen form's short name below the list when its title clashes, and only then", () => {
    const twin = "64b7f0c2a1b2c3d4e5f60742";
    const clashing = [
      { value: formId, label: "Leave request (leave-request)", shortName: "leave-request" },
      { value: twin, label: "Leave request (leave-2027)", shortName: "leave-2027" },
      { value: "64b7f0c2a1b2c3d4e5f60743", label: "Equipment" },
    ];
    const editor = (linkedForm: string | null) =>
      renderToStaticMarkup(
        <FaqEditor
          forms={clashing}
          id={id}
          version={4}
          initial={{ ...initial, linkedForm }}
          departments={departments}
          sections={sections}
        />,
      );
    const chosen = editor(twin);
    expect(chosenForm(chosen)).toBe(twin);
    expect(chosen).toContain(">Leave request (leave-request)</option>");
    expect(chosen).toContain('aria-describedby="faq-form-short-name"');
    expect(chosen).toContain(
      '<p id="faq-form-short-name">Short name of the chosen form: leave-2027</p>',
    );
    for (const plain of [editor("64b7f0c2a1b2c3d4e5f60743"), editor(null)]) {
      expect(plain).not.toContain("faq-form-short-name");
    }
  });

  it("says when there is nothing to link yet", () => {
    const html = renderToStaticMarkup(
      <FaqEditor
        forms={forms}
        initial={{ ...initial, linkedSections: [] }}
        departments={[]}
        sections={[]}
      />,
    );
    expect(html).toContain("nothing to link yet");
  });

  it("changes its lists one entry at a time", () => {
    expect(toggled(["all"], "hr", true)).toEqual(["all", "hr"]);
    expect(toggled(["all", "hr"], "all", false)).toEqual(["hr"]);
    expect(toggled(["all"], "all", true)).toEqual(["all"]);
    const one = withLink([], sections[0]!);
    expect(withLink(one, sections[0]!)).toEqual(one);
    expect(withLink(one, sections[1]!)).toHaveLength(2);
    expect(
      JSON.parse(listFields({ audiences: [], phrasings: [], linkedSections: one }).linkedSections),
    ).toEqual([{ policyId, sectionId: "0123456789abcdef" }]);
  });

  it("disables saving while the change is sent", () => {
    state.pending = true;
    expect(
      renderToStaticMarkup(
        <FaqEditor forms={forms} initial={initial} departments={[]} sections={[]} />,
      ),
    ).toContain('disabled="">Saving…');
  });
});

describe("the restore form", () => {
  it("posts the FAQ, its version, the version to restore and why", () => {
    const html = renderToStaticMarkup(<RestoreForm id={id} version={3} number={1} />);
    expect(namesIn(html)).toEqual(["id", "number", "reason", "version"]);
    expect(html).toContain('name="number" value="1"');
    expect(html).toContain("Restore version 1");
  });
});

describe("an FAQ that needs review", () => {
  it("names each stale section, a removed one as missing, and holds the confirm form", () => {
    const html = renderToStaticMarkup(
      <ReviewNotice
        sections={[
          { policyId, sectionId: "0123456789abcdef", label: "Leave: Booking" },
          { policyId, sectionId: "aaaaaaaaaaaaaaaa", label: null },
        ]}
        flaggedAt={new Date("2026-12-01T10:00:00Z")}
      >
        <ConfirmReviewForm id={id} version={4} />
      </ReviewNotice>,
    );
    expect(html).toContain(">Needs review</h2>");
    expect(html).toContain("<li>Leave: Booking</li>");
    expect(html).toContain("<li>No longer in the published policy</li>");
    expect(html).toContain('data-action="confirmFaq"');
  });

  it("confirms with only the FAQ and its version", () => {
    const html = renderToStaticMarkup(<ConfirmReviewForm id={id} version={4} />);
    expect(namesIn(html)).toEqual(["id", "version"]);
    expect(html).toContain('name="version" value="4"');
    expect(html).toContain("Still right: confirm");
    state.pending = true;
    expect(renderToStaticMarkup(<ConfirmReviewForm id={id} version={4} />)).toContain(
      'disabled="">Confirming…',
    );
  });
});

describe("a refused FAQ change", () => {
  const render = (result: FaqActionResult) =>
    renderToStaticMarkup(<FaqResult result={result} page={`/admin/faq/${id}/history`} />);

  it("links to the fresh-code challenge it was given", () => {
    const to = `/auth/two-factor?fresh=1&returnTo=${encodeURIComponent(`/admin/faq/${id}/history`)}`;
    const html = render({ kind: "reauthenticate", to });
    expect(html).toContain("Confirm with a code");
    expect(html).toContain(`href="${to.replace(/&/g, "&amp;")}"`);
  });

  it("shows fixed words, the service's own words only for invalid input, and nothing for success", () => {
    expect(render({ kind: "forbidden" })).toContain("Only HR members may change FAQs.");
    expect(render({ kind: "conflict", message: "Version 3 by someone else." })).not.toContain(
      "someone else",
    );
    expect(render({ kind: "conflict", message: "x" })).toContain("Your entries are kept");
    expect(render({ kind: "invalid", message: "question is required." })).toContain(
      "question is required.",
    );
    expect(render({ kind: "ok", requestId: "r" })).toBe("");
  });
});

describe("the line diff", () => {
  it("marks the lines kept, removed and added, in order", () => {
    expect(lineDiff("a\nb\nc", "a\nx\nc")).toEqual([
      { kind: "same", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "added", text: "x" },
      { kind: "same", text: "c" },
    ]);
    expect(lineDiff("a\r\nb", "a\nb").every((line) => line.kind === "same")).toBe(true);
    expect(lineDiff("", "new")).toEqual([
      { kind: "removed", text: "" },
      { kind: "added", text: "new" },
    ]);
  });

  it("falls back to the whole old and new text when either is very long", () => {
    const long = Array.from({ length: 401 }, (_, n) => `line ${n}`).join("\n");
    const lines = lineDiff(long, "short");
    expect(lines.filter((line) => line.kind === "removed")).toHaveLength(401);
    expect(lines.at(-1)).toEqual({ kind: "added", text: "short" });
  });

  it("renders as text, never as markup, and not at all when nothing changed", () => {
    const html = renderToStaticMarkup(
      <TextDiff label="The answer" before="Old" after={'<script>alert("x")</script>'} />,
    );
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(renderToStaticMarkup(<TextDiff label="The answer" before="Same" after="Same" />)).toBe(
      "",
    );
  });
});

describe("the FAQ views", () => {
  const entry = (number: number, answer: string) => ({
    id: `v${number}`,
    number,
    kind: number === 1 ? "create" : "edit",
    reason: number === 1 ? "Created" : "Clearer",
    changedBy: "00000000-0000-4000-8000-0000000000a1",
    at: new Date("2026-12-01T10:00:00Z"),
    question: "How many days of leave?",
    answer,
    audiences: ["all"],
    phrasings: [],
    linkedSections: [],
  });

  it("show each version's author, reason and what changed since the one before", () => {
    const html = renderToStaticMarkup(
      <VersionEntry
        entry={entry(2, "Twenty-five.")}
        previous={entry(1, "Twenty.")}
        departments={[]}
        current
      />,
    );
    expect(html).toContain("Version 2 (current)");
    expect(html).toContain("00000000-0000-4000-8000-0000000000a1");
    expect(html).toContain("Clearer");
    expect(html).toContain("The answer changed");
    expect(html).not.toContain("The question changed");
  });

  it("list each FAQ's status and audiences, naming a department that has gone", () => {
    const html = renderToStaticMarkup(
      <FaqTable
        faqs={[
          {
            id,
            question: "How many days of leave?",
            status: "needs_review",
            audiences: ["managers", departmentId, "64b7f0c2a1b2c3d4e5f60799"],
            number: 2,
            updatedAt: new Date("2026-12-01T10:00:00Z"),
          },
        ]}
        departments={departments}
      />,
    );
    expect(html).toContain("Needs review");
    expect(html).toContain("Managers, Payroll, A department that no longer exists");
    expect(html).toContain(`href="/admin/faq/${id}"`);
    expect(renderToStaticMarkup(<FaqTable faqs={[]} departments={[]} />)).toContain("No FAQs");
    expect(audienceWord("all", [])).toBe("Everyone");
  });
});

describe("the merge and split forms", () => {
  const other = "64b7f0c2a1b2c3d4e5f60799";

  it("merge with exactly both FAQs, both versions and a reason", () => {
    const html = renderToStaticMarkup(
      <MergeForm id={id} version={4} into={other} intoVersion={7} />,
    );
    expect(namesIn(html)).toEqual(["id", "into", "intoVersion", "reason", "version"]);
    expect(html).toContain(`name="into" value="${other}"`);
    expect(html).toContain('name="intoVersion" value="7"');
    expect(html).toContain('data-action="mergeFaq"');
  });

  it("split with the editor's fields, moving no phrasing until one is ticked", () => {
    const html = renderToStaticMarkup(
      <SplitForm
        id={id}
        version={4}
        phrasings={["leave days", "holiday count"]}
        initial={{ ...initial, question: "" }}
        departments={departments}
      />,
    );
    expect(namesIn(html)).toEqual(
      [
        "answer",
        "audiences",
        "id",
        "linkedSections",
        "phrasings",
        "question",
        "reason",
        "version",
      ].sort(),
    );
    expect(html).toContain('name="phrasings" value="[]"');
    expect(html).toContain("holiday count");
    expect(html).toMatch(/<button type="submit" disabled="">Split<\/button>/);
  });

  it("show a refusal and keep the entries", () => {
    state.result = { kind: "invalid", message: "Merged, the FAQ would have too many phrasings." };
    const html = renderToStaticMarkup(
      <MergeForm id={id} version={4} into={other} intoVersion={7} />,
    );
    expect(html).toContain("Merged, the FAQ would have too many phrasings.");
  });
});

describe("the editor answering a question group", () => {
  const group = {
    id: "3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c",
    open: true,
    fresh: true,
    codeLink: "/c",
  };
  const groupEditor = (fields: { id?: string; version?: number } = {}) =>
    renderToStaticMarkup(
      <FaqEditor
        {...fields}
        group={group}
        initial={initial}
        departments={departments}
        sections={sections}
        forms={forms}
      />,
    );

  beforeEach(() => {
    state.result = null;
    state.pending = false;
  });

  it("posts the group and the content for a new FAQ, and adds the FAQ, version and reason for an edit", () => {
    const fresh = groupEditor();
    expect(fresh).toContain('data-action="answerGroup"');
    expect(namesIn(fresh)).toEqual(
      [
        "answer",
        "audiences",
        "groupId",
        "linkedForm",
        "linkedSections",
        "phrasings",
        "question",
      ].sort(),
    );
    expect(fresh).toContain(`name="groupId" value="${group.id}"`);
    expect(fresh).toContain("Save and answer the group");
    expect(fresh).toContain('href="/admin/inbox"');

    const edit = groupEditor({ id, version: 4 });
    expect(namesIn(edit)).toEqual(
      [
        "answer",
        "audiences",
        "groupId",
        "id",
        "linkedForm",
        "linkedSections",
        "phrasings",
        "question",
        "reason",
        "version",
      ].sort(),
    );
    expect(edit).toContain('name="version" value="4"');
  });

  it("words who was told without a count of one to four", () => {
    expect(reachWords({ told: 0, notTold: 0 })).toBe("Nobody who asked can be told now.");
    expect(reachWords({ told: 6, notTold: 0 })).toBe("6 people who asked will be told.");
    expect(reachWords({ told: 6, notTold: 7 })).toBe(
      "6 people who asked will be told. 7 can't open this FAQ, so they weren't told.",
    );
    expect(reachWords({ someNotTold: true })).toBe(
      "Some of the people who asked can't open this FAQ, so they weren't told.",
    );
    expect(reachWords({ someNotTold: false })).not.toMatch(/\d/);
  });

  it("leaves the short forms' code link in the same tab", () => {
    state.result = { kind: "reauthenticate", to: "/auth/two-factor?reason=fresh" };
    const short = renderToStaticMarkup(
      <FaqResult result={state.result as FaqActionResult} page="/admin/faq/new" />,
    );
    expect(short).not.toContain("_blank");
    expect(short).toContain("Confirm with a code to change this FAQ, then submit it again.");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
