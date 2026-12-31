import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * "Reject" as HR uses it: code first, typing, a refused submit, a reload, a resubmit.
 * React's hooks are replaced by a small store that keeps each useState slot between renders, so the
 * form can be called as a function, its handlers fired, and called again, as React would re-render
 * it.
 */
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], at: 0, result: null as unknown }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState: (initial: unknown) => {
      const at = hooks.at++;
      if (!(at in hooks.slots)) {
        hooks.slots[at] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      }
      const set = (next: unknown) => {
        hooks.slots[at] = next;
      };
      return [hooks.slots[at], set];
    },
    // The dispatch is the action itself, so a test can tell which action the form posts to.
    useActionState: (action: unknown) => [hooks.result, action, false],
    useEffect: () => undefined,
  };
});
const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("next/link", () => ({
  default: (props: { href: string; children: ReactNode }) => ({
    type: "a",
    props: { href: props.href, children: props.children },
  }),
}));
const actions = vi.hoisted(() => ({ rejectSuggestionAction: vi.fn() }));
vi.mock("@/app/admin/suggestions/[id]/actions", () => actions);

const { RejectSuggestionForm } = await import("./reject-suggestion-form");
const { rejectSuggestionWords } = await import("./reject-suggestion-results");
const { answersHiddenWords, selfSuggestionWords, staleSuggestionWords } =
  await import("./suggestion-words");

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

const suggestionId = "7c1e2d3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f";
const codeLink = "/auth/two-factor?reason=fresh&returnTo=%2Fadmin%2Fsuggestions%2F7c1e";
type Standing = "waiting" | "decided" | "withdrawn" | "expired";
const bound = (change: { standing?: Standing; hidden?: boolean; fresh?: boolean } = {}) => ({
  id: suggestionId,
  standing: "waiting" as Standing,
  hidden: false,
  fresh: true,
  codeLink,
  ...change,
});

/** The tree with every function component (the mocked Link) replaced by what it returns. */
function expand(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expand);
  if (!isNode(value)) return value;
  if (typeof value.type === "function") {
    return expand((value.type as (props: object) => unknown)(value.props));
  }
  return { ...value, props: { ...value.props, children: expand(value.props.children) } };
}

/** One render, as React would make it with the hooks' current state. */
function render(suggestion = bound()) {
  hooks.at = 0;
  return expand(RejectSuggestionForm({ suggestion }));
}
const noteField = (tree: unknown) =>
  all(tree, (node) => node.type === "textarea" && node.props.name === "note")[0];
const type = (tree: unknown, value: string) =>
  (noteField(tree)!.props.onChange as (event: { target: { value: string } }) => void)({
    target: { value },
  });
const button = (tree: unknown) => all(tree, (node) => node.type === "button")[0]!;

beforeEach(() => {
  hooks.slots = [];
  hooks.result = null;
  vi.clearAllMocks();
});

describe("rejecting an FAQ suggestion", () => {
  it("asks for a code before showing the field, when the code isn't recent", () => {
    const tree = render(bound({ fresh: false }));
    expect(noteField(tree)).toBeUndefined();
    expect(all(tree, (node) => node.type === "a")[0]!.props.href).toBe(codeLink);
    expect(text(tree)).toContain("Rejecting needs a code from the last five minutes.");
    expect(text(tree)).toContain("Enter a code, then reload this page.");
  });

  it("posts the suggestion and a required note to the reject action", () => {
    const tree = render();
    expect(all(tree, (node) => node.type === "form")[0]!.props.action).toBe(
      actions.rejectSuggestionAction,
    );
    const hidden = all(tree, (node) => node.type === "input" && node.props.type === "hidden");
    expect(hidden.map((node) => [node.props.name, node.props.value])).toEqual([
      ["suggestionId", suggestionId],
    ]);
    expect(noteField(tree)!.props).toMatchObject({ required: true, maxLength: 1000 });
  });

  it("keeps the note when the code runs out, opens the code in a new tab, and rejects on resubmit", () => {
    let tree = render();
    type(tree, "The FAQ already covers carry-over.");
    hooks.result = { kind: "reauthenticate", to: "/auth/two-factor?reason=fresh&returnTo=x" };
    tree = render();
    expect(noteField(tree)!.props.value).toBe("The FAQ already covers carry-over.");
    expect(text(tree)).toContain(rejectSuggestionWords.reauthenticate);
    const confirm = all(tree, (node) => node.type === "a" && node.props.target === "_blank")[0]!;
    expect(confirm.props).toMatchObject({
      href: "/auth/two-factor?reason=fresh&returnTo=x",
      rel: "noopener",
    });
    // The page reloads with the code stale, then fresh again: nothing typed changes.
    hooks.result = null;
    tree = render(bound({ fresh: false }));
    expect(noteField(tree)!.props.value).toBe("The FAQ already covers carry-over.");
    expect(text(tree)).toContain(rejectSuggestionWords.reauthenticate);
    tree = render(bound({ fresh: true }));
    expect(noteField(tree)!.props.value).toBe("The FAQ already covers carry-over.");
    hooks.result = { kind: "ok" };
    expect(text(render())).toContain("The suggestion is rejected.");
  });

  it("keeps the note and the button while access recording is down, to submit again", () => {
    let tree = render();
    type(tree, "Not something the FAQ should say.");
    hooks.result = { kind: "answers_hidden" };
    tree = render();
    expect(text(tree)).toContain(answersHiddenWords);
    expect(noteField(tree)!.props).toMatchObject({
      value: "Not something the FAQ should say.",
      disabled: false,
    });
    expect(button(tree).props.disabled).toBe(false);
    // A reload that finds the words hidden says the same and still keeps the note.
    hooks.result = null;
    tree = render(bound({ hidden: true }));
    expect(text(tree)).toContain(answersHiddenWords);
    expect(noteField(tree)!.props.value).toBe("Not something the FAQ should say.");
  });

  it.each(["decided", "withdrawn", "expired"] as const)(
    "says a suggestion %s meanwhile no longer waits, and offers nothing more",
    (stopped) => {
      let tree = render();
      type(tree, "Out of scope.");
      hooks.result = { kind: stopped };
      tree = render();
      expect(text(tree)).toContain(staleSuggestionWords[stopped]);
      expect(noteField(tree)!.props).toMatchObject({ disabled: true, value: "Out of scope." });
      expect(button(tree).props.disabled).toBe(true);
      expect(all(tree, (node) => node.props.target === "_blank")).toEqual([]);
      // The reload that follows finds it so: the same words.
      hooks.result = null;
      expect(text(render(bound({ standing: stopped })))).toContain(staleSuggestionWords[stopped]);
    },
  );

  it("shows nothing on a page opened for a suggestion that doesn't wait, or whose words are hidden", () => {
    for (const standing of ["decided", "withdrawn", "expired"] as const) {
      hooks.slots = [];
      expect(render(bound({ standing }))).toBeNull();
    }
    hooks.slots = [];
    expect(render(bound({ hidden: true }))).toBeNull();
  });

  it("signs in in a new tab back to this suggestion, and shows a refused note's own words", () => {
    hooks.result = { kind: "signed-out" };
    const link = all(render(), (node) => node.props.target === "_blank")[0]!;
    expect(link.props.href).toBe(
      `/login?next=${encodeURIComponent(`/admin/suggestions/${suggestionId}`)}`,
    );
    hooks.result = { kind: "invalid", message: "A note is required." };
    expect(text(render())).toContain("A note is required.");
    // An HR member who sent the suggestion is told so, not that they can't decide suggestions.
    hooks.result = { kind: "self_change" };
    const own = render();
    expect(text(own)).toContain(selfSuggestionWords);
    // No retry can work, so the form closes, as for a decided suggestion.
    expect(noteField(own)!.props.disabled).toBe(true);
    expect(button(own).props.disabled).toBe(true);
    expect(selfSuggestionWords).toBe("You can't decide your own suggestion.");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
