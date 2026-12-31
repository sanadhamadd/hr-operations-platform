import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * "Suggest a change" as a member uses it: typing, a refused send, a resend. React's hooks are
 * replaced by a small store that keeps each useState slot between renders, so the form can be
 * called as a function, its handlers fired, and called again, as React would re-render it.
 */
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], at: 0, result: null as unknown }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) => {
      const at = hooks.at++;
      if (!(at in hooks.slots)) hooks.slots[at] = initial;
      return [hooks.slots[at], (next: unknown) => (hooks.slots[at] = next)];
    },
    // The dispatch is the action itself, so a test can tell which action the form posts to.
    useActionState: (action: unknown) => [hooks.result, action, false],
  };
});

const { SuggestChange } = await import("./suggest-change");
const { suggestWords } = await import("./suggestion-results");

type Node = { type: unknown; props: Record<string, unknown> };
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && "type" in value && "props" in value;
function all(value: unknown, keep: (node: Node) => boolean, found: Node[] = []): Node[] {
  if (Array.isArray(value)) value.forEach((item) => all(item, keep, found));
  else if (isNode(value)) {
    if (keep(value)) found.push(value);
    all(value.props.children, keep, found);
  }
  return found;
}
function text(value: unknown): string {
  if (Array.isArray(value)) return value.map(text).join("");
  if (typeof value === "string" || typeof value === "number") return String(value);
  return isNode(value) ? text(value.props.children) : "";
}

const faqId = "64b7f0c2a1b2c3d4e5f60710";
const action = vi.fn();
function render(id = faqId) {
  hooks.at = 0;
  return SuggestChange({ faqId: id, action }) as unknown;
}
const field = (tree: unknown, name: string) =>
  all(tree, (node) => node.type === "textarea" && node.props.name === name)[0];
const type = (tree: unknown, name: string, value: string) =>
  (field(tree, name)!.props.onChange as (event: { target: { value: string } }) => void)({
    target: { value },
  });

beforeEach(() => {
  hooks.slots = [];
  hooks.result = null;
});

describe("suggesting a change to an FAQ", () => {
  it("posts the FAQ, a required reason and optional wording to the action", () => {
    const tree = render();
    expect(all(tree, (node) => node.type === "form")[0]!.props.action).toBe(action);
    const hidden = all(tree, (node) => node.type === "input");
    expect(hidden.map((node) => [node.props.type, node.props.name, node.props.value])).toEqual([
      ["hidden", "faqId", faqId],
    ]);
    expect(field(tree, "reason")!.props).toMatchObject({ required: true, maxLength: 1000 });
    expect(field(tree, "wording")!.props).toMatchObject({ maxLength: 2000 });
    expect(field(tree, "wording")!.props.required).toBeUndefined();
  });

  it("keeps what was typed after a refusal, with the refusal's fixed words", () => {
    let tree = render();
    type(tree, "reason", "The carry-over limit is out of date.");
    type(tree, "wording", "You may carry over 5 days.");
    for (const kind of [
      "daily_limit",
      "invalid_input",
      "unavailable",
      "already_waiting",
    ] as const) {
      hooks.result = { kind };
      tree = render();
      expect(text(all(tree, (node) => node.props.role === "alert"))).toBe(suggestWords[kind]);
      expect(field(tree, "reason")!.props.value).toBe("The carry-over limit is out of date.");
      expect(field(tree, "wording")!.props.value).toBe("You may carry over 5 days.");
    }
  });

  it("keeps the text when the session ended, and signs in in a new tab back to this FAQ", () => {
    let tree = render();
    type(tree, "reason", "The carry-over limit is out of date.");
    hooks.result = { kind: "signed-out" };
    tree = render();
    expect(text(all(tree, (node) => node.props.role === "alert"))).toBe(suggestWords["signed-out"]);
    expect(field(tree, "reason")!.props.value).toBe("The carry-over limit is out of date.");
    const link = all(tree, (node) => node.type === "a")[0]!;
    expect(link.props).toMatchObject({
      href: `/login?next=%2Ffaq%2F${faqId}`,
      target: "_blank",
      rel: "noopener",
    });
    expect(text(link)).toBe("Sign in (opens a new tab)");
    hooks.result = { kind: "second-factor" };
    const code = all(render(), (node) => node.type === "a")[0]!;
    expect(code.props.href).toBe(`/auth/two-factor?returnTo=%2Ffaq%2F${faqId}`);
    expect(text(code)).toBe("Confirm with a code (opens a new tab)");
  });

  it("returns to the FAQ list, never to a path built from a malformed id", () => {
    hooks.result = { kind: "signed-out" };
    const link = all(render("../admin"), (node) => node.type === "a")[0]!;
    expect(link.props.href).toBe("/login?next=%2Ffaq");
  });

  it("thanks the member and shows no form once sent", () => {
    hooks.result = { kind: "sent" };
    const tree = render();
    expect(text(all(tree, (node) => node.props.role === "status"))).toBe(suggestWords.sent);
    expect(all(tree, (node) => node.type === "form")).toHaveLength(0);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
