import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PolicyActionResult } from "@/app/admin/policies/actions";

// The form state is set by each test, so a result can be rendered without posting anything.
const state = vi.hoisted(() => ({ result: null as unknown, pending: false }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useActionState: () => [state.result, () => undefined, state.pending],
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("@/app/admin/policies/actions", () => ({
  createPolicyAction: vi.fn(),
  savePolicyDraftAction: vi.fn(),
  publishPolicyAction: vi.fn(),
  discardPolicyDraftAction: vi.fn(),
}));

const { DiscardForm, DraftEditor, moveRow, NewPolicyForm, PublishForm, sectionsField } =
  await import("./policy-forms");
const { PolicyResult } = await import("./policy-result");
const { PolicyList, VersionList } = await import("./policy-list");

const id = "64b7f0c2a1b2c3d4e5f60710";
const sections = [
  { sectionId: "0123456789abcdef", heading: "Booking", body: "Two weeks ahead." },
  { sectionId: "fedcba9876543210", heading: "Carry-over", body: "Five days." },
];
const rows = [
  { key: 0, ...sections[0] },
  { key: 1, ...sections[1] },
  { key: 2, heading: "New", body: "Text." },
];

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

beforeEach(() => {
  state.result = null;
  state.pending = false;
});

describe("the policy forms", () => {
  it("each post exactly the fields their action reads", () => {
    expect(namesIn(renderToStaticMarkup(<NewPolicyForm />))).toEqual(["slug", "title"]);
    expect(
      namesIn(
        renderToStaticMarkup(
          <DraftEditor id={id} version={2} title="Leave" sections={sections} submitLabel="Save" />,
        ),
      ),
    ).toEqual(["id", "sections", "title", "version"]);
    expect(namesIn(renderToStaticMarkup(<PublishForm id={id} version={2} />))).toEqual([
      "changeNote",
      "id",
      "version",
    ]);
    expect(namesIn(renderToStaticMarkup(<DiscardForm id={id} version={2} />))).toEqual([
      "id",
      "version",
    ]);
  });

  it("start the draft editor from the sections given, ids included", () => {
    const html = renderToStaticMarkup(
      <DraftEditor id={id} version={4} title="Leave" sections={sections} submitLabel="Save" />,
    );
    const posted = decode(/name="sections" value="([^"]*)"/.exec(html)![1]);
    expect(JSON.parse(posted)).toEqual(sections);
    expect(html).toContain('name="version" value="4"');
    expect(html).toContain("Section 2");
    // The first section cannot move up, nor the last down.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Move section 1 up"/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Move section 2 down"/);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*aria-label="Move section 1 down"/);
  });

  it("move a section up or down, and leave the list unchanged at either end", () => {
    expect(moveRow(rows, 2, -1).map((row) => row.key)).toEqual([0, 2, 1]);
    expect(moveRow(rows, 0, 1).map((row) => row.key)).toEqual([1, 0, 2]);
    expect(moveRow(rows, 0, -1).map((row) => row.key)).toEqual([0, 1, 2]);
    expect(moveRow(rows, 2, 1).map((row) => row.key)).toEqual([0, 1, 2]);
  });

  it("post a new section without an id and keep the ids of the others", () => {
    expect(JSON.parse(sectionsField(moveRow(rows, 2, -1)))).toEqual([
      sections[0],
      { heading: "New", body: "Text." },
      sections[1],
    ]);
  });

  it("disable the button while a change is sent", () => {
    state.pending = true;
    expect(renderToStaticMarkup(<PublishForm id={id} version={2} />)).toContain(
      'disabled="">Publishing…',
    );
  });
});

describe("a refused policy change", () => {
  const render = (result: PolicyActionResult) =>
    renderToStaticMarkup(<PolicyResult result={result} page={`/admin/policies/${id}`} />);

  it("keeps the entries on a conflict, with a link to reload", () => {
    const html = render({ kind: "conflict", message: "The policy changed meanwhile." });
    expect(html).toContain("Your entries are kept until you reload.");
    expect(html).toContain(`href="/admin/policies/${id}"`);
  });

  it("links to the fresh-code challenge it was given", () => {
    const to = `/auth/two-factor?fresh=1&returnTo=${encodeURIComponent(`/admin/policies/${id}`)}`;
    const html = render({ kind: "reauthenticate", to });
    expect(html).toContain("Confirm with a code");
    expect(html).toContain(`href="${to.replace(/&/g, "&amp;")}"`);
  });

  it("shows the service's words for invalid input and nothing for success", () => {
    expect(render({ kind: "invalid", message: "slug must be 3 to 80 characters." })).toContain(
      "slug must be 3 to 80 characters.",
    );
    expect(render({ kind: "ok", requestId: "r" })).toBe("");
    expect(render({ kind: "forbidden" })).toContain("Only HR members may change policies.");
  });

  it("sends a signed-out member to sign in and back", () => {
    expect(render({ kind: "signed-out" })).toContain(
      `href="/login?next=${encodeURIComponent(`/admin/policies/${id}`)}"`,
    );
  });
});

describe("the policy lists", () => {
  it("show each policy's published version and whether a draft waits", () => {
    const html = renderToStaticMarkup(
      <PolicyList
        policies={[
          {
            id,
            slug: "leave",
            title: "Leave",
            version: 3,
            hasDraft: false,
            publishedNumber: 1,
            updatedAt: new Date(),
          },
          {
            id: "64b7f0c2a1b2c3d4e5f60711",
            slug: "remote",
            title: "Remote work",
            version: 1,
            hasDraft: true,
            publishedNumber: null,
            updatedAt: new Date(),
          },
        ]}
      />,
    );
    expect(html).toContain("Version 1");
    expect(html).toContain("Not published");
    expect(html).toContain("Draft waiting");
    expect(html).toContain(`href="/admin/policies/${id}"`);
  });

  it("show each version's number, publisher, time and note, and say when there is none", () => {
    const html = renderToStaticMarkup(
      <VersionList
        policyId={id}
        versions={[
          {
            id: "v2",
            number: 2,
            title: "Leave",
            changeNote: "Carry-over removed",
            publishedBy: "00000000-0000-4000-8000-0000000000a1",
            publishedAt: new Date("2026-12-01T10:00:00Z"),
          },
        ]}
      />,
    );
    expect(html).toContain("Carry-over removed");
    expect(html).toContain("00000000-0000-4000-8000-0000000000a1");
    expect(html).toContain("1 Dec 2026");
    expect(html).toContain(`href="/admin/policies/${id}/history/2"`);
    expect(renderToStaticMarkup(<VersionList policyId={id} versions={[]} />)).toContain(
      "not been published",
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
