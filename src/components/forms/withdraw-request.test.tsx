import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { WithdrawResult } from "./types";

// The form's state is set by the test, so a result is shown without posting.
const state = vi.hoisted(() => ({ result: null as unknown, pending: false }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useActionState: () => [state.result, () => undefined, state.pending],
}));

const { WithdrawRequest, withdrawWords } = await import("./withdraw-request");

const requestId = "00000000-0000-4000-8000-000000000001";
const render = (open: boolean, result: WithdrawResult | null = null) => {
  state.result = result;
  return renderToStaticMarkup(
    <WithdrawRequest requestId={requestId} version={3} open={open} action={vi.fn()} />,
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
  state.result = null;
  state.pending = false;
});

describe("the withdraw control", () => {
  it("is offered while the request waits, behind a confirm step, bound to the version shown", () => {
    const html = render(true);
    expect(html).toContain("<details>");
    expect(html).toContain("<summary>Withdraw this request</summary>");
    expect(html).toContain("can&#x27;t be reopened");
    expect(html).toMatch(/<button type="submit"[^>]*>Yes, withdraw it<\/button>/);
    // The post is the binding alone: no note, no reason, no other field.
    expect(hidden(html)).toEqual({ requestId, version: "3" });
    expect(html).not.toMatch(/<textarea|<input(?![^>]*type="hidden")/);
    expect(html).not.toContain('role="alert"');
  });

  it("is not offered once the request has ended", () => {
    expect(render(false)).toBe("");
  });

  it("can't be posted twice while a withdraw is under way", () => {
    state.pending = true;
    expect(render(true)).toMatch(/<button type="submit" disabled="">Yes, withdraw it/);
  });

  it.each([
    ["already_decided", false],
    ["changed", true],
  ] as const)(
    "explains %s beside the page read again, offering it again only while it waits",
    (kind, open) => {
      const html = render(open, { kind });
      expect(html).toContain(`<p role="alert"`);
      expect(html).toContain(withdrawWords[kind].replaceAll("'", "&#x27;"));
      expect(html.includes("<summary>")).toBe(open);
    },
  );

  it("has words for every refusal, and says the two that refresh apart", () => {
    expect(Object.keys(withdrawWords).sort()).toEqual(
      [
        "already_decided",
        "busy",
        "changed",
        "forbidden",
        "not_found",
        "rate_limited",
        "unavailable",
      ].sort(),
    );
    expect(withdrawWords.already_decided).toMatch(/decided/);
    expect(withdrawWords.changed).toMatch(/changed/);
    expect(withdrawWords.already_decided).not.toBe(withdrawWords.changed);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
