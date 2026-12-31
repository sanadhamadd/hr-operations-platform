import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The group editor as HR uses it: typing, a refused save, a page reload, a button. React's hooks
 * are replaced by a small store that keeps each useState slot between renders, so the editor can
 * be called as a function, its handlers fired, and called again, as React would re-render it.
 */
const hooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  at: 0,
  results: new Map<unknown, unknown>(),
}));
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
        hooks.slots[at] =
          typeof next === "function"
            ? (next as (value: unknown) => unknown)(hooks.slots[at])
            : next;
      };
      return [hooks.slots[at], set];
    },
    // The dispatch is the action itself, so a test can tell which action a form posts to.
    useActionState: (action: unknown) => [hooks.results.get(action) ?? null, action, false],
    useEffect: () => undefined,
  };
});
const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("next/link", () => ({
  default: (props: { href: string; children: ReactNode }) => ({
    type: "a",
    props: { href: props.href, children: props.children },
  }),
}));
const actions = vi.hoisted(() => ({
  answerGroupAction: vi.fn(),
  createFaqAction: vi.fn(),
  editFaqAction: vi.fn(),
  restoreFaqAction: vi.fn(),
  confirmFaqAction: vi.fn(),
  mergeFaqAction: vi.fn(),
  splitFaqAction: vi.fn(),
}));
vi.mock("@/app/admin/faq/actions", () => actions);

const { FaqEditor } = await import("./faq-forms");
const { faqMessages, longFormCodeWords, longFormConflictWords } = await import("./faq-result");

type Node = { type: unknown; props: Record<string, unknown> };
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && "type" in value && "props" in value;

/** The tree with every function component replaced by what it returns. */
function expand(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expand);
  if (!isNode(value)) return value;
  if (typeof value.type === "function") {
    return expand((value.type as (props: object) => unknown)(value.props));
  }
  return { ...value, props: { ...value.props, children: expand(value.props.children) } };
}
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

const groupId = "3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c";
const codeLink = "/auth/two-factor?reason=fresh&returnTo=%2Fadmin%2Fquestions";
/** The group as the page passes it: open, and HR's code recent, unless changed. */
const bound = (change: { open?: boolean; fresh?: boolean } = {}) => ({
  id: groupId,
  open: true,
  fresh: true,
  codeLink,
  ...change,
});
const id = "64b7f0c2a1b2c3d4e5f60710";
const departmentId = "64b7f0c2a1b2c3d4e5f60730";
const formId = "64b7f0c2a1b2c3d4e5f60740";
const base = {
  departments: [{ value: departmentId, label: "Payroll" }],
  sections: [],
  forms: [{ value: formId, label: "Request equipment" }],
  initial: {
    question: "How many days of leave?",
    answer: "Twenty-five.",
    audiences: ["all"],
    phrasings: ["leave days"],
    linkedSections: [],
    linkedForm: null,
  },
};
type Props = Parameters<typeof FaqEditor>[0];

let props: Props;
let tree: unknown;
const render = (change: Partial<Props> = {}) => {
  props = { ...props, ...change };
  hooks.at = 0;
  tree = expand(FaqEditor(props) as ReactElement | null);
  return tree;
};
const one = (keep: (node: Node) => boolean) => {
  const found = all(tree, keep);
  expect(found).toHaveLength(1);
  return found[0]!;
};
const byId = (htmlId: string) => one((node) => node.props.id === htmlId);
const button = (words: string) => one((node) => node.type === "button" && text(node) === words);
const type = (node: Node, value: string) =>
  (node.props.onChange as (event: object) => void)({ target: { value } });
const form = () => one((node) => node.type === "form");
/** What the form would post: every named field's value. */
const posted = () =>
  Object.fromEntries(
    all(tree, (node) => typeof node.props.name === "string").map((node) => [
      node.props.name,
      node.props.value,
    ]),
  );
const answeredWith = (result: unknown) => hooks.results.set(actions.answerGroupAction, result);

/** Types into every kind of field the editor has. */
function typeEverything() {
  type(byId("faq-question"), "Can leave carry over to next year?");
  type(byId("faq-answer"), "Up to five days, booked by March.");
  const payroll = one(
    (node) =>
      node.type === "label" && text(node).includes("Payroll") && Array.isArray(node.props.children),
  );
  const box = all(payroll, (node) => node.type === "input")[0]!;
  (box.props.onChange as (event: object) => void)({ target: { checked: true } });
  render();
  type(
    one((node) => node.props["aria-label"] === "Phrasing 1"),
    "carry over leave",
  );
  type(byId("faq-form"), formId);
  type(byId("faq-reason"), "Answers the carry-over group");
  render();
}
const typed = {
  question: "Can leave carry over to next year?",
  answer: "Up to five days, booked by March.",
  audiences: JSON.stringify(["all", departmentId]),
  phrasings: JSON.stringify(["carry over leave"]),
  linkedSections: "[]",
  linkedForm: formId,
  reason: "Answers the carry-over group",
};

beforeEach(() => {
  hooks.slots = [];
  hooks.results.clear();
  router.refresh.mockReset();
  props = { ...base, group: bound(), id, version: 4 } as Props;
  render();
});

describe("the group editor, as HR uses it", () => {
  it("keeps every typed field when the code runs out mid-edit, and resubmits after a new code", () => {
    typeEverything();
    expect(posted()).toEqual({ ...typed, groupId, id, version: "4" });

    answeredWith({ kind: "reauthenticate", to: "/auth/two-factor?reason=fresh" });
    render();
    expect(text(tree)).toContain(longFormCodeWords);
    expect(longFormCodeWords.startsWith("Confirm with a code to continue.")).toBe(true);
    const code = one((node) => node.type === "a" && node.props.target === "_blank");
    expect(code.props).toMatchObject({ href: "/auth/two-factor?reason=fresh", rel: "noopener" });
    // Nothing typed goes into the address it opens.
    expect(String(code.props.href)).not.toMatch(/carry|leave/i);
    expect(posted()).toEqual({ ...typed, groupId, id, version: "4" });
    expect(form().props.action).toBe(actions.answerGroupAction);

    // A code entered in the other tab; the same form is sent again, and this time it is saved.
    answeredWith({
      kind: "ok",
      requestId: "r",
      faqId: id,
      version: 5,
      number: 4,
      reach: { told: 6, notTold: 0 },
    });
    render();
    expect(all(tree, (node) => node.type === "form")).toHaveLength(0);
    expect(text(tree)).toContain("Answered");
    expect(text(tree)).toContain("6 people who asked will be told.");
  });

  it("changes only the version when HR chooses the latest one, keeping every typed field", () => {
    typeEverything();
    answeredWith({ kind: "conflict", message: "Changed.", latestVersion: 6 });
    render();
    expect(text(tree)).toContain(longFormConflictWords);
    expect(longFormConflictWords).toBe("This FAQ changed, reload to see the latest version.");
    expect(text(tree)).not.toContain("Reload this page");
    expect(one((node) => node.type === "a" && text(node).includes("latest")).props).toMatchObject({
      href: `/admin/faq/${id}`,
      target: "_blank",
      rel: "noopener",
    });
    // Told, but not moved: the form still saves against the version it opened.
    expect(posted()).toEqual({ ...typed, groupId, id, version: "4" });

    (button("Use the latest version").props.onClick as () => void)();
    render();
    expect(posted()).toEqual({ ...typed, groupId, id, version: "6" });
    expect(all(tree, (node) => text(node) === "Use the latest version")).toHaveLength(0);
    expect(form().props.action).toBe(actions.answerGroupAction);
  });

  it("offers no version to move to when the latest can't be read", () => {
    answeredWith({ kind: "conflict", message: "Changed." });
    render();
    expect(text(tree)).toContain(longFormConflictWords);
    expect(all(tree, (node) => text(node) === "Use the latest version")).toHaveLength(0);
    expect(posted().version).toBe("4");
  });

  it("keeps the entries through the reload after a group was resolved first, and saves them as a new FAQ", () => {
    typeEverything();
    answeredWith({ kind: "group_resolved" });
    // The reload shows the group resolved; the open editor stays.
    render({ group: bound({ open: false }) });
    expect(text(tree)).toContain(faqMessages.group_resolved);
    expect(faqMessages.group_resolved).toBe("This question group was already resolved.");
    expect(posted()).toEqual({ ...typed, groupId, id, version: "4" });

    (button("Save it as a new FAQ instead").props.onClick as () => void)();
    render();
    expect(form().props.action).toBe(actions.createFaqAction);
    const content: Record<string, string> = { ...typed };
    delete content.reason;
    expect(posted()).toEqual(content);
  });

  it("shows no form when opened on a group already resolved", () => {
    hooks.slots = [];
    expect(render({ group: bound({ open: false }) })).toBeNull();
  });

  it("keeps saying who was told through the reload after the answer", () => {
    answeredWith({
      kind: "ok",
      requestId: "r",
      faqId: id,
      version: 5,
      number: 4,
      reach: { told: 0, notTold: 0 },
    });
    render({ group: bound({ open: false }) });
    expect(text(tree)).toContain("Answered");
  });

  it("asks for a code before showing any field when opened without a recent one", () => {
    hooks.slots = [];
    render({ group: bound({ fresh: false }) });
    expect(all(tree, (node) => node.type === "form")).toHaveLength(0);
    expect(text(tree)).toContain("Enter a code to answer this group");
    expect(one((node) => node.type === "a").props.href).toBe(codeLink);
  });

  it("keeps every typed field when a reload finds the code no longer recent, and saves after a new one", () => {
    typeEverything();
    render({ group: bound({ fresh: false }) });
    expect(posted()).toEqual({ ...typed, groupId, id, version: "4" });
    expect(text(tree)).toContain(longFormCodeWords);
    expect(
      all(tree, (node) => node.type === "button" && node.props.type === "submit"),
    ).toHaveLength(0);
    expect(one((node) => node.type === "a" && node.props.href === codeLink).props).toMatchObject({
      target: "_blank",
      rel: "noopener",
    });

    (button("I've entered a code").props.onClick as () => void)();
    expect(router.refresh).toHaveBeenCalledOnce();
    render({ group: bound() });
    expect(posted()).toEqual({ ...typed, groupId, id, version: "4" });
    expect(button("Save and answer the group").props.type).toBe("submit");
  });

  it("hides the group's save when a reload finds the group resolved, and says so", () => {
    typeEverything();
    render({ group: bound({ open: false }) });
    expect(text(tree)).toContain("This question group was already resolved.");
    expect(
      all(tree, (node) => node.type === "button" && node.props.type === "submit"),
    ).toHaveLength(0);
    expect(posted()).toEqual({ ...typed, groupId, id, version: "4" });
  });

  it("still offers to save the entries as a new FAQ when the group is resolved and the code stale together", () => {
    typeEverything();
    render({ group: bound({ open: false, fresh: false }) });
    expect(text(tree)).toContain("This question group was already resolved.");
    expect(all(tree, (node) => text(node) === "I've entered a code")).toHaveLength(0);

    (button("Save it as a new FAQ instead").props.onClick as () => void)();
    render();
    expect(form().props.action).toBe(actions.createFaqAction);
    expect(button("Create FAQ").props.type).toBe("submit");
    const content: Record<string, string> = { ...typed };
    delete content.reason;
    expect(posted()).toEqual(content);

    // The create is refused for the code; the entries stay and the code opens in a new tab.
    hooks.results.set(actions.createFaqAction, {
      kind: "reauthenticate",
      to: "/auth/two-factor?reason=fresh",
    });
    render();
    expect(posted()).toEqual(content);
    expect(
      one((node) => node.type === "a" && node.props.href === "/auth/two-factor?reason=fresh").props,
    ).toMatchObject({ target: "_blank", rel: "noopener" });
  });

  it("opens sign-in and the second factor in a new tab, so the entries stay", () => {
    for (const [kind, words] of [
      ["signed-out", "Sign in"],
      ["second-factor", "Enter a code"],
    ] as const) {
      answeredWith({ kind });
      render();
      expect(one((node) => node.type === "a" && text(node).startsWith(words)).props).toMatchObject({
        target: "_blank",
        rel: "noopener",
      });
    }
  });

  it("puts no count on the page when some who asked weren't told", () => {
    for (const someNotTold of [true, false]) {
      answeredWith({
        kind: "ok",
        requestId: "r",
        faqId: id,
        version: 5,
        number: 4,
        reach: { someNotTold },
      });
      render();
      expect(text(tree)).toContain("Answered");
      expect(text(tree)).not.toMatch(/\d/);
    }
    expect(text(tree)).not.toContain("weren't told");
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
