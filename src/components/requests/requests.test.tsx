import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The form state is set by each test, so a refused result can be rendered without posting.
const state = vi.hoisted(() => ({ result: null as unknown, typed: "" }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useActionState: () => [state.result, () => undefined, false],
    useState: (initial: unknown) => [state.typed || initial, () => undefined],
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }));

const { DecisionForm, ReasonForm } = await import("./decision-forms");
const { bindingOf, decisionFields, refusalOf, bindingFields } = await import("./results");
const { noteNotice, refreshAfter, resultWords } = await import("./labels");

const id = "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const binding = { id, version: 2, stepIndex: 0, stepKind: "manager" as const };
const action = vi.fn();

const decision = (shown: typeof binding | null = binding, open = true) =>
  renderToStaticMarkup(
    <DecisionForm
      action={action}
      binding={shown}
      open={open}
      heading="Your decision"
      page={`/approvals/${id}`}
      done="/approvals"
    />,
  );
const reason = (open = true) =>
  renderToStaticMarkup(
    <ReasonForm
      kind="close"
      action={action}
      binding={binding}
      open={open}
      heading="Close this request"
      page={`/admin/requests/${id}`}
      done="/admin/requests"
      label="Reason"
      submitLabel="Close request"
    />,
  );

beforeEach(() => {
  state.result = null;
  state.typed = "";
});

describe("the decision forms", () => {
  it("keep what was typed when a post is refused (React resets uncontrolled fields)", () => {
    state.typed = "Please add the dates.";
    for (const result of [
      { kind: "changed" },
      { kind: "busy" },
      { kind: "invalid", field: "note", message: "Too long." },
    ]) {
      state.result = result;
      expect(decision()).toContain(">Please add the dates.</textarea>");
    }
    state.result = { kind: "invalid", field: "reason", message: "Too long." };
    expect(reason()).toContain(">Please add the dates.</textarea>");
  });

  it("show the notice on each note and reason field, named by aria-describedby", () => {
    for (const html of [decision(), reason()]) {
      const describedBy = html.match(/<textarea[^>]*aria-describedby="([^"]+)"/)![1]!;
      expect(html).toMatch(new RegExp(`id="${describedBy}"[^>]*>${noteNotice}<`));
    }
  });

  it("name the field and the error together when the field is refused", () => {
    state.result = {
      kind: "invalid",
      field: "note",
      message: "Give a reason to reject this request.",
    };
    const html = decision();
    expect(html).toMatch(/aria-describedby="[^"]+-notice [^"]+-error"/);
    expect(html).toContain("Give a reason to reject this request.");
    expect(html).not.toContain('role="alert"');
  });

  it("post only the binding and their own fields, each name once beside the binding", () => {
    const named = (html: string) =>
      [...html.matchAll(/<(?:input|textarea)[^>]*name="([^"]+)"/g)].map((match) => match[1]);
    expect(named(decision())).toEqual([...bindingFields, "note"]);
    expect(named(reason())).toEqual([...bindingFields, "reason"]);
    for (const fields of Object.values(decisionFields)) {
      const plain = fields.map((field) => field.replace(/\?$/, ""));
      expect(new Set(plain).size).toBe(plain.length);
    }
  });

  it("explain a stale binding, and read the page again for it", () => {
    state.result = { kind: "already_decided" };
    expect(decision()).toContain(resultWords.already_decided);
    state.result = { kind: "reauthenticate", to: "/auth/fresh?returnTo=x" };
    expect(reason()).toContain('href="/auth/fresh?returnTo=x"');
    expect(reason()).toContain(resultWords.reauthenticate.replace("'", "&#x27;"));
    expect(resultWords.reauthenticate).toMatch(/type the note or reason again/);
    expect([...refreshAfter].sort()).toEqual([
      "already_decided",
      "answers_hidden",
      "changed",
      "not_found",
      "requester_left",
    ]);
  });

  it("after the page is read again, post the new version and keep what was typed", () => {
    // The page keeps the form at the same place, so its state (the typed note) survives the
    // read, while the hidden binding comes from the page's new props.
    state.typed = "Back on the 12th.";
    state.result = { kind: "changed" };
    const before = decision({ ...binding, version: 2 });
    const after = decision({ ...binding, version: 3 });
    expect(before).toContain('name="version" value="2"');
    expect(after).toContain('name="version" value="3"');
    expect(after).not.toContain('value="2"');
    for (const html of [before, after]) expect(html).toContain(">Back on the 12th.</textarea>");
  });

  it("keep the explanation once the action is no longer offered, without the fields", () => {
    for (const kind of ["already_decided", "not_found", "changed"] as const) {
      state.result = { kind };
      const html = decision(null, false);
      expect(html).toContain(resultWords[kind]);
      expect(html).toContain("Your decision");
      expect(html).not.toMatch(/<form|<textarea|<button/);
      expect(reason(false)).toContain(resultWords[kind]);
      expect(reason(false)).not.toContain("<form");
    }
    // Nothing to explain, or a success on its way to the queue: nothing at all.
    state.result = null;
    expect(decision(null, false)).toBe("");
    state.result = { kind: "ok", requestId: id, version: 3 };
    expect(reason(false)).toBe("");
  });
});

describe("the binding and refusals", () => {
  const fields = { id, version: "2", stepIndex: "0", stepKind: "manager" };

  it("reads a well-formed binding of a kind the action decides, and nothing else", () => {
    expect(bindingOf(fields, ["manager"])).toEqual({
      requestId: id,
      version: 2,
      stepIndex: 0,
      stepKind: "manager",
    });
    for (const bad of [
      { ...fields, stepKind: "hr" },
      { ...fields, id: id.toUpperCase() },
      { ...fields, version: "02" },
      { ...fields, stepIndex: "-1" },
      { ...fields, stepIndex: undefined },
    ]) {
      expect(bindingOf(bad, ["manager"])).toBeNull();
    }
  });

  it("answers forbidden for not_authorized, and unavailable for anything unknown", () => {
    expect(refusalOf("not_authorized", "x", "note")).toEqual({ kind: "forbidden" });
    expect(refusalOf("conflict", "x", "note")).toEqual({ kind: "unavailable" });
    expect(refusalOf("invalid_input", "Too long.", "reason")).toEqual({
      kind: "invalid",
      field: "reason",
      message: "Too long.",
    });
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
