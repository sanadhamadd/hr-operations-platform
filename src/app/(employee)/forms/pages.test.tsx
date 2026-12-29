import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireEmployeeAccess: vi.fn(),
  listForms: vi.fn(),
  getForm: vi.fn(),
  myDraft: vi.fn(),
  myDrafts: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("not found");
  }),
  RequestChangeRefused: class RequestChangeRefused extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  },
  // The data layer's outage, which the real orUnavailable checks for.
  DataUnavailable: class DataUnavailable extends Error {},
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/data/internal/policy", () => ({ DataUnavailable: mocks.DataUnavailable }));
vi.mock("next/navigation", () => ({ notFound: mocks.notFound, redirect: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({ requireEmployeeAccess: mocks.requireEmployeeAccess }));
vi.mock("@/lib/data/access/forms", () => ({ listForms: mocks.listForms, getForm: mocks.getForm }));
vi.mock("@/lib/data/access/request-changes", () => ({
  myDraft: mocks.myDraft,
  myDrafts: mocks.myDrafts,
}));
vi.mock("./actions", () => ({ saveDraftAction: vi.fn(), discardDraftAction: vi.fn() }));

const listPage = (await import("./page")).default as () => Promise<ReactElement>;
const formPage = (await import("./[slug]/page")).default as (props: {
  params: Promise<{ slug: string }>;
}) => Promise<ReactElement>;

const capabilities = { role: "employee" };
const form = {
  formId: "507f1f77bcf86cd799439011",
  versionId: "507f1f77bcf86cd799439012",
  number: 2,
  slug: "leave",
  title: "Leave <b>request</b>",
  description: "Ask for time off.",
  chain: ["manager", "hr"],
  fields: [{ key: "reason", label: "Reason", type: "text", required: true, maxLength: 200 }],
};
const draft = (change: object = {}) => ({
  draftId: "507f1f77bcf86cd799439013",
  formId: form.formId,
  formVersionId: form.versionId,
  needsReview: false,
  values: { reason: "Family" },
  version: 3,
  submitKey: "a".repeat(32),
  updatedAt: new Date("2026-12-20T00:00:00Z"),
  ...change,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireEmployeeAccess.mockResolvedValue({ capabilities });
  mocks.listForms.mockResolvedValue([]);
  mocks.myDrafts.mockResolvedValue([]);
  mocks.getForm.mockResolvedValue(form);
  mocks.myDraft.mockResolvedValue(null);
});

describe("an outage", () => {
  // The draft reads report an outage as the data layer's DataUnavailable, as every read does.
  const down = () => new mocks.DataUnavailable();
  const list = async () => renderToStaticMarkup(await listPage());
  const fill = async () =>
    renderToStaticMarkup(await formPage({ params: Promise.resolve({ slug: "leave" }) }));
  const unavailableNotEmpty = (html: string) => {
    expect(html).toContain("Not available right now.");
    expect(html).not.toContain("There are no forms");
    expect(html).not.toContain("<form");
  };

  it("shows the list as unavailable when the forms or the drafts can't be read", async () => {
    mocks.listForms.mockRejectedValueOnce(new mocks.DataUnavailable());
    unavailableNotEmpty(await list());
    mocks.listForms.mockResolvedValue([form]);
    mocks.myDrafts.mockRejectedValueOnce(down());
    unavailableNotEmpty(await list());
    // Both at once, as in a full outage: one answer, without waiting on the drafts at all.
    mocks.myDrafts.mockClear();
    mocks.listForms.mockRejectedValueOnce(down());
    unavailableNotEmpty(await list());
    expect(mocks.myDrafts).not.toHaveBeenCalled();
  });

  it("shows a form as unavailable, never an empty one, when it or its draft can't be read", async () => {
    mocks.getForm.mockRejectedValueOnce(new mocks.DataUnavailable());
    unavailableNotEmpty(await fill());
    // The form was read but the draft wasn't: an empty form could be saved over the draft.
    mocks.myDraft.mockRejectedValueOnce(down());
    unavailableNotEmpty(await fill());
    expect(mocks.notFound).not.toHaveBeenCalled();
    mocks.getForm.mockResolvedValueOnce(null);
    await expect(fill()).rejects.toThrow("not found");
  });

  it("throws on every other refusal and error, so neither is shown as an outage", async () => {
    // A refusal is an answer, not an outage.
    const refused = new mocks.RequestChangeRefused("not_authorized");
    mocks.myDraft.mockRejectedValueOnce(refused);
    await expect(fill()).rejects.toBe(refused);
    mocks.myDrafts.mockRejectedValueOnce(refused);
    await expect(list()).rejects.toBe(refused);
    const bug = new TypeError("x is undefined");
    mocks.getForm.mockRejectedValueOnce(bug);
    await expect(fill()).rejects.toBe(bug);
    mocks.listForms.mockRejectedValueOnce(bug);
    await expect(list()).rejects.toBe(bug);
  });
});

describe("the forms list", () => {
  it("lists the viewer's forms as text, with one heading", async () => {
    mocks.listForms.mockResolvedValue([form]);
    const html = renderToStaticMarkup(await listPage());
    expect(mocks.listForms).toHaveBeenCalledWith(capabilities);
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain('href="/forms/leave"');
    expect(html).toContain("Leave &lt;b&gt;request&lt;/b&gt;");
    expect(html).not.toContain("<b>");
  });

  it("says when there are no forms", async () => {
    const html = renderToStaticMarkup(await listPage());
    expect(html).toContain("There are no forms for you to fill in at the moment.");
    expect(html).not.toContain("Drafts you can no longer submit");
  });

  it("notes a saved draft of a form the viewer may use", async () => {
    mocks.listForms.mockResolvedValue([form]);
    mocks.myDrafts.mockResolvedValue([
      { formId: form.formId, slug: "leave", title: form.title, version: 3, usable: true },
    ]);
    const html = renderToStaticMarkup(await listPage());
    expect(html).toContain("You have a saved draft.");
    expect(html).not.toContain("Discard draft");
  });

  it("shows a draft of a form no longer for the viewer as unusable, with Discard", async () => {
    mocks.myDrafts.mockResolvedValue([
      { formId: form.formId, slug: "retired", title: "Old form", version: 7, usable: false },
    ]);
    const html = renderToStaticMarkup(await listPage());
    expect(html).toContain("Drafts you can no longer submit");
    expect(html).toContain("Can&#x27;t be submitted");
    expect(html).toContain("Discard draft");
    expect(html).toContain(`name="formId" value="${form.formId}"`);
    expect(html).toContain('name="version" value="7"');
    expect(html).not.toContain('href="/forms/retired"');
  });
});

describe("forms whose titles read the same", () => {
  const other = { slug: "leave-2027", title: "leave  Request", description: "" };
  const leave = { slug: "leave", title: "Leave request", description: "" };

  it("shows each one's short name, only for the titles that clash", async () => {
    mocks.listForms.mockResolvedValue([leave, other, { ...form, slug: "equipment", title: "Kit" }]);
    const html = renderToStaticMarkup(await listPage());
    expect(html).toContain("Short name: leave<");
    expect(html).toContain("Short name: leave-2027<");
    expect(html).not.toContain("Short name: equipment");
    expect(html.match(/Short name:/g)).toHaveLength(2);
  });

  it("counts a draft that can't be submitted against the forms listed, and names it in Discard", async () => {
    mocks.listForms.mockResolvedValue([leave]);
    mocks.myDrafts.mockResolvedValue([
      { formId: form.formId, slug: "leave-old", title: "LEAVE REQUEST", version: 2, usable: false },
    ]);
    const html = renderToStaticMarkup(await listPage());
    expect(html).toContain("Short name: leave<");
    expect(html).toContain("Short name: leave-old<");
    expect(html).toContain('aria-label="Discard your draft of LEAVE REQUEST (leave-old)"');
  });

  it("changes nothing when no titles clash", async () => {
    mocks.listForms.mockResolvedValue([leave]);
    mocks.myDrafts.mockResolvedValue([
      { formId: form.formId, slug: "retired", title: "Old form", version: 7, usable: false },
      { formId: form.formId, slug: "leave", title: "Leave request", version: 3, usable: true },
    ]);
    const html = renderToStaticMarkup(await listPage());
    expect(html).not.toContain("Short name");
    expect(html).toContain('aria-label="Discard your draft of Old form"');
  });
});

describe("a form", () => {
  const render = async (slug = "leave") =>
    renderToStaticMarkup(await formPage({ params: Promise.resolve({ slug }) }));

  it("reads the form for the viewer by slug, and a hidden form is not found", async () => {
    await render();
    expect(mocks.getForm).toHaveBeenCalledWith(capabilities, "leave");
    expect(mocks.myDraft).toHaveBeenCalledWith(capabilities, form.formId);
    mocks.getForm.mockResolvedValue(null);
    await expect(render("hidden")).rejects.toThrow("not found");
    expect(mocks.myDraft).toHaveBeenCalledTimes(1);
  });

  it("shows the saved draft's answers and version, with no banner", async () => {
    mocks.myDraft.mockResolvedValue(draft());
    const html = await render();
    expect(html).toContain('value="Family"');
    expect(html).toContain('name="version" value="3"');
    expect(html).not.toContain("This form has changed");
    // The submit key stays on the server: the action reads it back when it submits.
    expect(html).not.toContain("a".repeat(32));
  });

  it("shows a banner when the form was republished since the draft was saved", async () => {
    mocks.myDraft.mockResolvedValue(draft({ needsReview: true }));
    const html = await render();
    expect(html).toContain("This form has changed since you saved your draft.");
    expect(html).toContain('name="formVersionId" value="507f1f77bcf86cd799439012"');
  });

  it("says where the request goes", async () => {
    expect(await render()).toContain("goes to your manager and then to HR");
    mocks.getForm.mockResolvedValue({ ...form, chain: ["hr"] });
    expect(await render()).toContain("Once submitted, this goes to HR.");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
