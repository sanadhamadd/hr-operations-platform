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
  listLinkableForms: vi.fn(),
  listFaqVersions: vi.fn(),
  staleAnswerCounts: vi.fn(),
  listDepartments: vi.fn(),
  listPublishedPolicies: vi.fn(),
  getPublishedPolicy: vi.fn(),
}));

vi.mock("server-only", () => ({}));
// The data layer's outage, which the real orUnavailable checks for; nothing else counts as one.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));
vi.mock("@/lib/data/internal/policy", () => outage);
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));
vi.mock("@/lib/auth/session", () => ({ requireHrAccess: mocks.requireHrAccess }));
vi.mock("@/lib/data/access/faqs", () => ({
  listFaqsForHr: mocks.listFaqsForHr,
  getFaqForEdit: mocks.getFaqForEdit,
  listLinkableForms: mocks.listLinkableForms,
  listFaqVersions: mocks.listFaqVersions,
  staleAnswerCounts: mocks.staleAnswerCounts,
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
    MergeForm: form("merge"),
    SplitForm: form("split"),
  };
});

type Props = { params?: Promise<{ id: string }>; searchParams?: Promise<Record<string, unknown>> };
type Page = (props: Props) => Promise<ReactElement>;

const list = (await import("./page")).default as Page;
const create = (await import("./new/page")).default as Page;
const edit = (await import("./[id]/page")).default as Page;
const history = (await import("./[id]/history/page")).default as Page;
const mergePage = (await import("./[id]/merge/page")).default as Page;
const splitPage = (await import("./[id]/split/page")).default as Page;

const id = "64b7f0c2a1b2c3d4e5f60710";
const policyId = "64b7f0c2a1b2c3d4e5f60720";
const departmentId = "64b7f0c2a1b2c3d4e5f60730";
const caps = { isHr: true };
const formId = "64b7f0c2a1b2c3d4e5f60740";
const formChoice = { value: formId, label: "Request equipment" };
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
  linkedForm: null,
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
  mocks.staleAnswerCounts.mockResolvedValue({});
  mocks.getFaqForEdit.mockResolvedValue(faq());
  mocks.listLinkableForms.mockResolvedValue([
    { id: formId, slug: "request-equipment", title: "Request equipment" },
  ]);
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
    ["merge", mergePage],
    ["split", splitPage],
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
    ["merge", mergePage],
    ["split", splitPage],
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

describe("answers from an older version", () => {
  const listed = (faqId: string, question: string) => ({ ...faq(), id: faqId, question });
  const [a, b, c] = [
    "64b7f0c2a1b2c3d4e5f60711",
    "64b7f0c2a1b2c3d4e5f60712",
    "64b7f0c2a1b2c3d4e5f60713",
  ];

  it("shows a count from five up and only under 5 below it, for the FAQs listed", async () => {
    mocks.listFaqsForHr.mockResolvedValue([
      listed(a, "Can I <b>carry</b> leave?"),
      listed(b, "Who signs off travel?"),
      listed(c, "Where is the handbook?"),
    ]);
    mocks.staleAnswerCounts.mockResolvedValue({
      [a]: { count: null, countBand: "under_5" },
      [b]: { count: 7, countBand: "5_or_more" },
    });
    const markup = await html(list);
    expect(mocks.staleAnswerCounts).toHaveBeenCalledWith(caps, [a, b, c]);
    expect(markup).toContain("Answers from an older version</h2>");
    expect(markup).toContain(`href="/admin/faq/${a}"`);
    expect(markup).toContain("Can I &lt;b&gt;carry&lt;/b&gt; leave?</a>: under 5");
    expect(markup).toContain("Who signs off travel?</a>: 7");
    const section = markup.slice(markup.indexOf('<section aria-labelledby="older-answers"'));
    expect(section).toContain(`href="/admin/faq/${b}"`);
    expect(section).not.toContain(`href="/admin/faq/${c}"`);
    expect(section).not.toContain("Where is the handbook?");
    expect(markup).not.toMatch(/under 5[^<]*\d/);
  });

  it("shows no section when there are none, or the count cannot be read", async () => {
    mocks.listFaqsForHr.mockResolvedValue([listed(a, "Can I carry leave?")]);
    expect(await html(list)).not.toContain("Answers from an older version");
    mocks.staleAnswerCounts.mockRejectedValue(new outage.DataUnavailable());
    const markup = await html(list);
    expect(markup).not.toContain("Answers from an older version");
    expect(markup).toContain(">FAQ</h1>");
  });
});

describe("the FAQ editor", () => {
  it("starts a new FAQ with no audience chosen, offering departments and published sections", async () => {
    const [props] = formProps(await html(create), "editor");
    expect(props).toMatchObject({
      initial: { audiences: [], phrasings: [], linkedSections: [], linkedForm: null },
      departments: [{ value: departmentId, label: "Payroll" }],
      sections: [{ policyId, sectionId: "0123456789abcdef", label: "Leave: Booking" }],
      forms: [formChoice],
    });
    expect(mocks.getPublishedPolicy).toHaveBeenCalledWith(caps, "leave");
    expect(mocks.listLinkableForms).toHaveBeenCalledWith(caps);
  });

  it("edits from the FAQ's linked form, offering the active forms", async () => {
    mocks.getFaqForEdit.mockResolvedValue(faq({ linkedForm: formId }));
    const [props] = formProps(await html(edit), "editor");
    expect(props).toMatchObject({ initial: { linkedForm: formId }, forms: [formChoice] });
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

describe("merging an FAQ", () => {
  const other = "64b7f0c2a1b2c3d4e5f60799";
  const listing = (fields: object) => ({
    audiences: ["all"],
    number: 1,
    updatedAt: new Date(),
    ...fields,
  });

  it("offers every unmerged FAQ but this one to keep, and no merge yet", async () => {
    mocks.listFaqsForHr.mockResolvedValue([
      listing({ id, question: "This one", status: "active" }),
      listing({ id: other, question: "The other", status: "needs_review" }),
      listing({ id: "64b7f0c2a1b2c3d4e5f60798", question: "Gone", status: "merged" }),
    ]);
    const markup = await html(mergePage);
    expect(markup).toContain(`<option value="${other}">The other</option>`);
    expect(markup).not.toContain(`value="${id}"`);
    expect(markup).not.toContain("Gone");
    expect(formProps(markup, "merge")).toEqual([]);
  });

  it("compares the two and posts both versions once the FAQ to keep is chosen", async () => {
    mocks.getFaqForEdit.mockImplementation(async (_caps: unknown, wanted: string) =>
      wanted === id
        ? faq()
        : faq({
            id: other,
            question: "Leave allowance?",
            phrasings: [{ text: "LEAVE  days", addedBy: "u", addedAt: new Date() }],
            version: 9,
          }),
    );
    const markup = await html(mergePage, { into: other });
    expect(formProps(markup, "merge")).toEqual([{ id, version: 5, into: other, intoVersion: 9 }]);
    // The kept FAQ gains this one's question; a phrasing it already says is not repeated.
    expect(markup).toContain("<li>How many days of leave?</li>");
    expect(markup).not.toContain("<li>leave days</li>");
    // Both are for everyone, so no one loses this FAQ's wording.
    expect(markup.match(/For: Everyone/g)).toHaveLength(2);
    expect(markup).not.toContain("no longer shown to");
  });

  it("names who will no longer see this wording when the FAQ kept reaches fewer people", async () => {
    mocks.getFaqForEdit.mockImplementation(async (_caps: unknown, wanted: string) =>
      wanted === id
        ? faq({ audiences: ["managers", departmentId] })
        : faq({ id: other, question: "Leave allowance?", audiences: ["hr"], version: 9 }),
    );
    const markup = await html(mergePage, { into: other });
    expect(markup).toContain("For: Managers, Payroll");
    expect(markup).toContain("For: HR");
    expect(markup).toContain("no longer shown to: Managers, Payroll.");
    expect(formProps(markup, "merge")).toEqual([{ id, version: 5, into: other, intoVersion: 9 }]);
  });

  it.each([
    ["itself", id],
    ["a malformed id", "../x"],
  ])("does not merge into %s", async (_, into) => {
    const markup = await html(mergePage, { into });
    expect(formProps(markup, "merge")).toEqual([]);
  });

  it("offers nothing for an FAQ already merged", async () => {
    mocks.getFaqForEdit.mockResolvedValue(faq({ status: "merged", mergedInto: other }));
    const markup = await html(mergePage, { into: other });
    expect(formProps(markup, "merge")).toEqual([]);
    expect(markup).toContain("already merged");
  });
});

describe("splitting an FAQ", () => {
  it("offers its phrasings and starts from its answer, audiences and live links", async () => {
    const [props] = formProps(await html(splitPage), "split");
    expect(props).toMatchObject({
      id,
      version: 5,
      phrasings: ["leave days"],
      initial: {
        question: "",
        answer: "Twenty-five.",
        audiences: ["all"],
        linkedSections: [{ policyId, sectionId: "0123456789abcdef", label: "Leave: Booking" }],
      },
    });
  });

  it("offers nothing for an FAQ with no phrasings, or a merged one", async () => {
    mocks.getFaqForEdit.mockResolvedValue(faq({ phrasings: [] }));
    expect(formProps(await html(splitPage), "split")).toEqual([]);
    mocks.getFaqForEdit.mockResolvedValue(faq({ status: "merged", mergedInto: id }));
    expect(formProps(await html(splitPage), "split")).toEqual([]);
  });
});

describe("audiencesLost", () => {
  it("is what the merged FAQ reaches and the FAQ kept does not", async () => {
    const { audiencesLost } = await import("./shared");
    expect(audiencesLost(["managers", departmentId], ["hr"])).toEqual(["managers", departmentId]);
    expect(audiencesLost(["managers", "hr"], ["hr"])).toEqual(["managers"]);
    expect(audiencesLost(["all"], ["managers"])).toEqual(["all"]);
    expect(audiencesLost(["managers", departmentId], ["all"])).toEqual([]);
    expect(audiencesLost(["hr"], ["hr", "managers"])).toEqual([]);
  });
});

describe("formOptions", () => {
  const long = `${"A very long form title that goes on ".repeat(3)}and on`.slice(0, 120);
  const listed = [
    { id: "64b7f0c2a1b2c3d4e5f60750", slug: "leave-request", title: "Leave request" },
    { id: "64b7f0c2a1b2c3d4e5f60751", slug: "leave-request-2027", title: " Leave  Request" },
    { id: "64b7f0c2a1b2c3d4e5f60752", slug: "equipment", title: "Equipment" },
    { id: "64b7f0c2a1b2c3d4e5f60753", slug: "long-a", title: long },
    { id: "64b7f0c2a1b2c3d4e5f60754", slug: "long-b", title: long },
  ];

  it("adds the short name only to titles that read the same, keeping each form's id", async () => {
    const { formOptions } = await import("./shared");
    expect(formOptions(listed)).toEqual([
      {
        value: listed[0]!.id,
        label: "Leave request (leave-request)",
        shortName: "leave-request",
      },
      {
        value: listed[1]!.id,
        label: " Leave  Request (leave-request-2027)",
        shortName: "leave-request-2027",
      },
      { value: listed[2]!.id, label: "Equipment" },
      { value: listed[3]!.id, label: `${long} (long-a)`, shortName: "long-a" },
      { value: listed[4]!.id, label: `${long} (long-b)`, shortName: "long-b" },
    ]);
  });

  it("leaves titles that don't clash as they are", async () => {
    const { formOptions } = await import("./shared");
    const distinct = [listed[0]!, listed[2]!, listed[3]!];
    expect(formOptions(distinct)).toEqual(
      distinct.map((form) => ({ value: form.id, label: form.title })),
    );
  });
});

describe("the editor's links to merge and split", () => {
  it("appear for an FAQ that can be merged or split, and not once merged", async () => {
    const markup = await html(edit);
    expect(markup).toContain(`href="/admin/faq/${id}/merge"`);
    expect(markup).toContain(`href="/admin/faq/${id}/split"`);
    mocks.getFaqForEdit.mockResolvedValue(faq({ status: "merged", mergedInto: id }));
    const merged = await html(edit);
    expect(merged).not.toContain("/merge");
    expect(merged).not.toContain("/split");
  });
});

describe("an outage", () => {
  const other = "64b7f0c2a1b2c3d4e5f60799";
  type Mock = ReturnType<typeof vi.fn>;
  /** Only the FAQ to keep fails, after this FAQ was read. */
  const intoFails = (error: Error) =>
    mocks.getFaqForEdit.mockImplementation(async (_caps: unknown, wanted: string) => {
      if (wanted === id) return faq();
      throw error;
    });
  const failing = (mock: Mock) => (error: Error) => mock.mockRejectedValue(error);
  const cases: [string, Page, Record<string, unknown>, (error: Error) => void][] = [
    ["the editor, reading the FAQ", edit, {}, failing(mocks.getFaqForEdit)],
    ["the editor, reading its forms", edit, {}, failing(mocks.listLinkableForms)],
    ["the editor, reading a policy's sections", edit, {}, failing(mocks.getPublishedPolicy)],
    ["a new FAQ, reading the departments", create, {}, failing(mocks.listDepartments)],
    ["the history, reading the FAQ", history, {}, failing(mocks.getFaqForEdit)],
    ["the history, reading its versions", history, {}, failing(mocks.listFaqVersions)],
    ["the merge, reading the FAQ", mergePage, {}, failing(mocks.getFaqForEdit)],
    ["the merge, reading the FAQs to choose from", mergePage, {}, failing(mocks.listFaqsForHr)],
    ["the merge, reading the FAQ to keep", mergePage, { into: other }, intoFails],
    [
      "the merge, reading the departments",
      mergePage,
      { into: other },
      failing(mocks.listDepartments),
    ],
    ["the split, reading the FAQ", splitPage, {}, failing(mocks.getFaqForEdit)],
    ["the split, reading the policies", splitPage, {}, failing(mocks.listPublishedPolicies)],
  ];

  it.each(cases)(
    "says %s can't be done now: no form, no empty list, never not found",
    async (_label, page, query, fail) => {
      mocks.listFaqsForHr.mockResolvedValue([
        { id: other, question: "Leave allowance?", status: "active" },
      ]);
      fail(new outage.DataUnavailable());
      const markup = await html(page, query);
      expect(markup).toContain("Not available right now.");
      expect(markup).not.toContain("<form");
      expect(markup).not.toContain("There is no other FAQ");
      expect(mocks.notFound).not.toHaveBeenCalled();
    },
  );

  it.each(cases)(
    "throws a real bug on from %s, never shown as an outage",
    async (_label, page, query, fail) => {
      const bug = new TypeError("x is undefined");
      fail(bug);
      await expect(page(props(query))).rejects.toBe(bug);
    },
  );
});

describe("the FAQ list in an outage", () => {
  type Fail = (error: Error) => void;
  const cases: [string, Fail][] = [
    ["the departments", (error) => mocks.listDepartments.mockRejectedValue(error)],
    ["the FAQs", (error) => mocks.listFaqsForHr.mockRejectedValue(error)],
    [
      "the review queue",
      (error) =>
        mocks.listFaqsForHr.mockImplementation(async (_caps, filter: { status?: string } = {}) => {
          if (filter.status === "needs_review") throw error;
          return [];
        }),
    ],
  ];

  it.each(cases)(
    "says the list can't be shown when %s can't be read: never an empty list",
    async (_label, fail) => {
      fail(new outage.DataUnavailable());
      const markup = await html(list);
      expect(markup).toContain("Not available right now.");
      expect(markup).toContain(">FAQ</h1>");
      expect(markup).not.toContain("No FAQs");
      expect(markup).not.toContain("<table");
    },
  );

  it.each([
    ...cases,
    ["the older-answer counts", (error: Error) => mocks.staleAnswerCounts.mockRejectedValue(error)],
  ] as [string, Fail][])("throws a real bug on from %s", async (_label, fail) => {
    mocks.listFaqsForHr.mockResolvedValue([faq()]);
    const bug = new TypeError("x is undefined");
    fail(bug);
    await expect(list(props())).rejects.toBe(bug);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
