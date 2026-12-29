import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireHrAccess: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
  listPolicies: vi.fn(),
  getPolicyForEdit: vi.fn(),
  getPublishedPolicy: vi.fn(),
  listPolicyVersions: vi.fn(),
  getPolicyVersion: vi.fn(),
  listFaqsFlaggedByPublish: vi.fn(),
}));

vi.mock("server-only", () => ({}));
// The data layer's outage, which the real orUnavailable checks for; nothing else counts as one.
const outage = vi.hoisted(() => ({ DataUnavailable: class DataUnavailable extends Error {} }));
vi.mock("@/lib/data/internal/policy", () => outage);
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));
vi.mock("@/lib/auth/session", () => ({ requireHrAccess: mocks.requireHrAccess }));
vi.mock("@/lib/data/access/policies", () => ({
  listPolicies: mocks.listPolicies,
  getPolicyForEdit: mocks.getPolicyForEdit,
  getPublishedPolicy: mocks.getPublishedPolicy,
  listPolicyVersions: mocks.listPolicyVersions,
  getPolicyVersion: mocks.getPolicyVersion,
}));
vi.mock("@/lib/data/access/faqs", () => ({
  listFaqsFlaggedByPublish: mocks.listFaqsFlaggedByPublish,
}));
// The forms are client components tested on their own; here each renders what it was given.
vi.mock("@/components/policies/policy-forms", () => {
  const form = (name: string) =>
    function MockForm(props: object) {
      return <form data-form={name}>{JSON.stringify(props)}</form>;
    };
  return {
    NewPolicyForm: form("new"),
    DraftEditor: form("draft"),
    PublishForm: form("publish"),
    DiscardForm: form("discard"),
  };
});

type Props = { params?: Promise<{ id: string }>; searchParams?: Promise<Record<string, unknown>> };
type Page = (props: Props) => Promise<ReactElement>;

const list = (await import("./page")).default as Page;
const create = (await import("./new/page")).default as Page;
const edit = (await import("./[id]/page")).default as Page;
const history = (await import("./[id]/history/page")).default as Page;
const pastVersion = (await import("./[id]/history/[number]/page")).default as unknown as (props: {
  params: Promise<{ id: string; number: string }>;
}) => Promise<ReactElement>;

const id = "64b7f0c2a1b2c3d4e5f60710";
const caps = { isHr: true };
const sections = [{ sectionId: "0123456789abcdef", heading: "Booking", body: "Two weeks ahead." }];
const published = {
  versionId: "64b7f0c2a1b2c3d4e5f60799",
  number: 1,
  publishedAt: new Date("2026-12-01T10:00:00Z"),
};
const policy = (change: object = {}) => ({
  id,
  slug: "annual-leave",
  title: "Annual leave",
  version: 3,
  draft: null,
  published,
  ...change,
});

const props = (query: Record<string, unknown> = {}): Props => ({
  params: Promise.resolve({ id }),
  searchParams: Promise.resolve(query),
});
const html = async (page: Page, query: Record<string, unknown> = {}) =>
  renderToStaticMarkup(await page(props(query)));
/** The props a mocked form was rendered with. */
const formProps = (markup: string, name: string) => {
  const match = new RegExp(`data-form="${name}">([^<]*)</form>`).exec(markup);
  return match
    ? JSON.parse(
        match[1]
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, "&")
          .replace(/&#x27;/g, "'"),
      )
    : null;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireHrAccess.mockResolvedValue({ capabilities: caps });
  mocks.listPolicies.mockResolvedValue([]);
  mocks.getPolicyForEdit.mockResolvedValue(policy());
  mocks.getPublishedPolicy.mockResolvedValue({ title: "Annual leave", sections });
  mocks.listPolicyVersions.mockResolvedValue([]);
  mocks.listFaqsFlaggedByPublish.mockResolvedValue([]);
});

describe("every policy page", () => {
  it.each([
    ["the list", list],
    ["new", create],
    ["the editor", edit],
    ["the history", history],
  ])("%s reads nothing when the session refuses HR access", async (_, page) => {
    mocks.requireHrAccess.mockRejectedValue(new Error("REDIRECT /chat"));
    await expect(page(props())).rejects.toThrow("REDIRECT /chat");
    for (const read of [
      mocks.listPolicies,
      mocks.getPolicyForEdit,
      mocks.getPublishedPolicy,
      mocks.listPolicyVersions,
    ]) {
      expect(read).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["the editor", edit],
    ["the history", history],
  ])("%s is not found for a policy that does not exist", async (_, page) => {
    mocks.getPolicyForEdit.mockResolvedValue(null);
    await expect(page(props())).rejects.toThrow("NOT_FOUND");
  });
});

describe("the policy list", () => {
  it("has one heading and a link to a new policy", async () => {
    const markup = await html(list);
    expect(markup.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(markup).toContain(">Policies</h1>");
    expect(markup).toContain('href="/admin/policies/new"');
    expect(mocks.listPolicies).toHaveBeenCalledWith(caps);
  });
});

describe("the policy editor", () => {
  it("edits the draft when there is one, with publish and discard", async () => {
    const draft = {
      title: "Annual leave (draft)",
      sections,
      updatedBy: "u",
      updatedAt: new Date(),
    };
    mocks.getPolicyForEdit.mockResolvedValue(policy({ draft }));
    const markup = await html(edit);
    expect(formProps(markup, "draft")).toMatchObject({
      id,
      version: 3,
      title: "Annual leave (draft)",
      sections,
      submitLabel: "Save draft",
    });
    expect(formProps(markup, "publish")).toMatchObject({ id, version: 3 });
    expect(formProps(markup, "discard")).toMatchObject({ id, version: 3 });
    expect(mocks.listFaqsFlaggedByPublish).toHaveBeenCalledWith(caps, id);
    expect(markup).toContain("No FAQ will be marked for review");
    expect(markup).toContain("Version 1 published");
  });

  it("lists, above the publish form, the FAQs publishing would mark for review", async () => {
    const draft = { title: "Annual leave", sections: [], updatedBy: "u", updatedAt: new Date() };
    mocks.getPolicyForEdit.mockResolvedValue(policy({ draft }));
    const faqId = "64b7f0c2a1b2c3d4e5f60770";
    mocks.listFaqsFlaggedByPublish.mockResolvedValue([
      {
        id: faqId,
        question: "When do I book leave?",
        status: "active",
        staleSections: [{ policyId: id, sectionId: "0123456789abcdef" }],
      },
    ]);
    const markup = await html(edit);
    expect(markup).toContain("Publishing marks this FAQ for review");
    expect(markup).toContain(`href="/admin/faq/${faqId}"`);
    expect(markup).toContain("(Booking)");
    expect(markup.indexOf("When do I book leave?")).toBeLessThan(
      markup.indexOf('data-form="publish"'),
    );
  });

  it("previews nothing, and offers no publish, without a draft", async () => {
    await html(edit);
    expect(mocks.listFaqsFlaggedByPublish).not.toHaveBeenCalled();
  });

  it("starts a draft from the published text, ids kept, with nothing to publish yet", async () => {
    const markup = await html(edit);
    expect(mocks.getPublishedPolicy).toHaveBeenCalledWith(caps, "annual-leave");
    expect(formProps(markup, "draft")).toMatchObject({
      title: "Annual leave",
      sections,
      submitLabel: "Save as draft",
    });
    expect(formProps(markup, "publish")).toBeNull();
    expect(formProps(markup, "discard")).toBeNull();
    expect(markup).toContain("readers keep seeing the published version");
  });

  it.each([
    ["saved", "Saved."],
    ["published", "Published."],
    ["discarded", "Draft discarded."],
  ])("says %s once it has happened", async (key, words) => {
    expect(await html(edit, { [key]: "1" })).toContain(`role="status"`);
    expect(await html(edit, { [key]: "1" })).toContain(words);
    expect(await html(edit)).not.toContain(`role="status"`);
  });
});

describe("the policy history", () => {
  it("lists the published versions and links back to the policy", async () => {
    mocks.listPolicyVersions.mockResolvedValue([
      {
        id: "v1",
        number: 1,
        title: "Annual leave",
        changeNote: "First issue",
        publishedBy: "00000000-0000-4000-8000-0000000000a1",
        publishedAt: new Date("2026-12-01T10:00:00Z"),
      },
    ]);
    const markup = await html(history);
    expect(markup).toContain("First issue");
    expect(markup).toContain(`href="/admin/policies/${id}"`);
    expect(mocks.listPolicyVersions).toHaveBeenCalledWith(caps, id);
  });
});

describe("a past policy version", () => {
  const props = (number: string) => ({ params: Promise.resolve({ id, number }) });

  it("shows the version's text, number and change note, read-only", async () => {
    mocks.getPolicyVersion.mockResolvedValue({
      number: 2,
      title: "Annual leave",
      sections,
      changeNote: "Booking moved to two weeks",
      publishedBy: "00000000-0000-4000-8000-0000000000a1",
      publishedAt: new Date("2026-12-01T10:00:00Z"),
    });
    const markup = renderToStaticMarkup(await pastVersion(props("2")));
    expect(mocks.getPolicyVersion).toHaveBeenCalledWith(caps, id, 2);
    expect(markup).toContain("Two weeks ahead.");
    expect(markup).toContain("Booking moved to two weeks");
    expect(markup).not.toContain("<form");
    expect(markup).toContain(`href="/admin/policies/${id}/history"`);
  });

  it.each(["0", "x", "1e3", "12345678901"])("is not found for the number %s", async (number) => {
    await expect(pastVersion(props(number))).rejects.toThrow("NOT_FOUND");
    expect(mocks.getPolicyVersion).not.toHaveBeenCalled();
  });

  it("is not found for a version that does not exist, and reads nothing without access", async () => {
    mocks.getPolicyVersion.mockResolvedValue(null);
    await expect(pastVersion(props("9"))).rejects.toThrow("NOT_FOUND");
    mocks.requireHrAccess.mockRejectedValue(new Error("REDIRECT /access-denied"));
    mocks.getPolicyVersion.mockClear();
    await expect(pastVersion(props("1"))).rejects.toThrow("REDIRECT");
    expect(mocks.getPolicyVersion).not.toHaveBeenCalled();
  });
});

describe("an outage", () => {
  type Mock = ReturnType<typeof vi.fn>;
  const versionPage = () => pastVersion({ params: Promise.resolve({ id, number: "1" }) });
  const asPage = (page: Page) => () => page(props());
  const cases: [string, () => Promise<ReactElement>, Mock, object?][] = [
    ["the list", asPage(list), mocks.listPolicies],
    ["the editor, reading the policy", asPage(edit), mocks.getPolicyForEdit],
    ["the editor, reading the published text", asPage(edit), mocks.getPublishedPolicy],
    [
      "the editor, reading the FAQs a publish would flag",
      asPage(edit),
      mocks.listFaqsFlaggedByPublish,
      { draft: { title: "Annual leave", sections } },
    ],
    ["the history, reading the policy", asPage(history), mocks.getPolicyForEdit],
    ["the history, reading its versions", asPage(history), mocks.listPolicyVersions],
    ["a past version", versionPage, mocks.getPolicyVersion],
  ];

  it.each(cases)(
    "says %s can't be read now: no editor, no empty list, never not found",
    async (_label, page, read, change = {}) => {
      mocks.getPolicyForEdit.mockResolvedValue(policy(change));
      read.mockRejectedValue(new outage.DataUnavailable());
      const markup = renderToStaticMarkup(await page());
      expect(markup).toContain("Not available right now.");
      expect(markup).not.toContain("<form");
      expect(markup).not.toMatch(/No policies yet|has not been published yet/);
      expect(mocks.notFound).not.toHaveBeenCalled();
    },
  );

  it.each(cases)(
    "throws a real bug on from %s, never shown as an outage",
    async (_label, page, read, change = {}) => {
      mocks.getPolicyForEdit.mockResolvedValue(policy(change));
      const bug = new TypeError("x is undefined");
      read.mockRejectedValue(bug);
      await expect(page()).rejects.toBe(bug);
    },
  );
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
