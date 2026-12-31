import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FreshProofExpired } from "@/lib/auth/fresh-code";

vi.mock("server-only", () => ({}));

// The request's headers, as the browser sent them; only origin, host and sec-fetch-site are read.
let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));

const revalidatePath = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...args: unknown[]) => revalidatePath(...args) }));

const requireHrAction = vi.fn();
vi.mock("@/lib/auth/session", () => ({
  requireHrAction: (...a: unknown[]) => requireHrAction(...a),
}));

const changes = vi.hoisted(() => {
  class FaqChangeRefused extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  const names = [
    "createFaq",
    "editFaq",
    "restoreFaq",
    "confirmFaq",
    "mergeFaq",
    "splitFaq",
    "answerGroup",
  ] as const;
  const fns = Object.fromEntries(names.map((name) => [name, vi.fn()])) as Record<
    (typeof names)[number],
    ReturnType<typeof vi.fn>
  >;
  return { FaqChangeRefused, fns };
});
// Each change's own window, distinct so a test can tell which one an action asked for.
const windows = vi.hoisted(() => ({
  createFaq: 301,
  editFaq: 302,
  restoreFaq: 303,
  confirmFaq: 304,
  mergeFaq: 305,
  splitFaq: 306,
  answerGroup: 307,
}));

vi.mock("@/lib/data/access/faq-changes", () => ({
  FaqChangeRefused: changes.FaqChangeRefused,
  freshFaqChanges: windows,
  freshGroupAnswer: windows.answerGroup,
  ...changes.fns,
}));

const getFaqForEdit = vi.fn();
vi.mock("@/lib/data/access/faqs", () => ({
  getFaqForEdit: (...a: unknown[]) => getFaqForEdit(...a),
}));

const actions = await import("./actions");
const { fns, FaqChangeRefused } = changes;

const faqId = "64b7f0c2a1b2c3d4e5f60710";
const policyId = "64b7f0c2a1b2c3d4e5f60720";
const otherId = "64b7f0c2a1b2c3d4e5f60711";
const viewerId = "00000000-0000-4000-8000-0000000000e1";
const caps = { authUserId: viewerId };
const proof = { authUserId: viewerId, at: 1 };
const content = {
  question: "How many days of leave?",
  answer: "Twenty-five.",
  audiences: ["all", "managers"],
  phrasings: ["leave days"],
  linkedSections: [{ policyId, sectionId: "0123456789abcdef" }],
};
const posted = {
  question: content.question,
  answer: content.answer,
  audiences: JSON.stringify(content.audiences),
  phrasings: JSON.stringify(content.phrasings),
  linkedSections: JSON.stringify(content.linkedSections),
};

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.append(name, value);
  return data;
};

const valid: Record<string, Record<string, string>> = {
  createFaqAction: posted,
  editFaqAction: { id: faqId, version: "2", ...posted, reason: "Clearer answer" },
  restoreFaqAction: { id: faqId, version: "3", number: "1", reason: "Back to the first" },
  confirmFaqAction: { id: faqId, version: "2" },
  mergeFaqAction: { id: faqId, version: "2", into: otherId, intoVersion: "5", reason: "Same" },
  splitFaqAction: { id: faqId, version: "2", ...posted, reason: "Two questions" },
};
const kinds: [string, keyof typeof fns, string][] = [
  ["createFaqAction", "createFaq", "/admin/faq/new"],
  ["editFaqAction", "editFaq", `/admin/faq/${faqId}`],
  ["restoreFaqAction", "restoreFaq", `/admin/faq/${faqId}/history`],
  ["confirmFaqAction", "confirmFaq", `/admin/faq/${faqId}`],
  ["mergeFaqAction", "mergeFaq", `/admin/faq/${faqId}/merge`],
  ["splitFaqAction", "splitFaq", `/admin/faq/${faqId}/split`],
];

type Action = (previous: null, data: FormData) => Promise<Record<string, unknown>>;
const action = (name: string) => (actions as unknown as Record<string, Action>)[name]!;

const sameSite = () =>
  new Headers({
    origin: "http://127.0.0.1:3100",
    host: "127.0.0.1:3100",
    "sec-fetch-site": "same-origin",
  });

let logged: string[];

beforeEach(() => {
  requestHeaders = sameSite();
  requireHrAction.mockReset().mockResolvedValue({ viewer: {}, capabilities: caps, proof });
  revalidatePath.mockReset();
  for (const fn of Object.values(fns)) fn.mockReset().mockResolvedValue({ version: 4, number: 3 });
  fns.createFaq.mockResolvedValue({ faqId, version: 1, number: 1 });
  fns.mergeFaq.mockResolvedValue({ survivorId: otherId, version: 6, number: 4, repointed: [] });
  fns.splitFaq.mockResolvedValue({ faqId: otherId, version: 1, number: 1, sourceVersion: 3 });
  logged = [];
  vi.spyOn(console, "warn").mockImplementation((line: unknown) => void logged.push(String(line)));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("each HR FAQ action", () => {
  it.each(kinds)("%s makes its one change when everything is in order", async (name, change) => {
    const result = await action(name)(null, form(valid[name]!));
    expect(result).toMatchObject({ kind: "ok" });
    expect(fns[change]).toHaveBeenCalledTimes(1);
    expect(revalidatePath).toHaveBeenCalledWith("/admin/faq", "layout");
  });

  it.each(kinds)("%s asks for a code as recent as its change needs", async (name, change, page) => {
    await action(name)(null, form(valid[name]!));
    expect(requireHrAction.mock.calls[0]![0]).toEqual({
      freshWithin: windows[change],
      returnTo: page,
    });
  });

  it("passes the proof, the content and the action's request id", async () => {
    const created = await action("createFaqAction")(null, form(valid.createFaqAction!));
    expect(fns.createFaq).toHaveBeenCalledWith(proof, caps, content, {
      requestId: created.requestId,
    });
    expect(created).toMatchObject({ kind: "ok", faqId, version: 1, number: 1 });

    const edited = await action("editFaqAction")(null, form(valid.editFaqAction!));
    expect(fns.editFaq).toHaveBeenCalledWith(proof, caps, faqId, 2, content, {
      reason: "Clearer answer",
      requestId: edited.requestId,
    });

    const restored = await action("restoreFaqAction")(null, form(valid.restoreFaqAction!));
    expect(fns.restoreFaq).toHaveBeenCalledWith(proof, caps, faqId, 3, 1, {
      reason: "Back to the first",
      requestId: restored.requestId,
    });
    expect(restored).toMatchObject({ kind: "ok", version: 4, number: 3 });
    expect(new Set([created.requestId, edited.requestId, restored.requestId]).size).toBe(3);

    const confirmed = await action("confirmFaqAction")(null, form(valid.confirmFaqAction!));
    expect(fns.confirmFaq).toHaveBeenCalledWith(proof, caps, faqId, 2, {
      requestId: confirmed.requestId,
    });
  });

  it("passes the chosen form, null for no form, and nothing when no form was posted", async () => {
    const formId = "64b7f0c2a1b2c3d4e5f60740";
    await action("createFaqAction")(null, form({ ...valid.createFaqAction!, linkedForm: formId }));
    expect(fns.createFaq.mock.calls[0]![2]).toEqual({ ...content, linkedForm: formId });

    await action("editFaqAction")(null, form({ ...valid.editFaqAction!, linkedForm: "none" }));
    expect(fns.editFaq.mock.calls[0]![4]).toEqual({ ...content, linkedForm: null });

    await action("editFaqAction")(null, form(valid.editFaqAction!));
    expect(fns.editFaq.mock.calls[1]![4]).not.toHaveProperty("linkedForm");

    await action("splitFaqAction")(null, form(valid.splitFaqAction!));
    expect(fns.splitFaq.mock.calls[0]![4]).not.toHaveProperty("linkedForm");
  });

  it("merges into the chosen FAQ and splits into a new one, naming the FAQ to go to", async () => {
    const merged = await action("mergeFaqAction")(null, form(valid.mergeFaqAction!));
    expect(fns.mergeFaq).toHaveBeenCalledWith(proof, caps, faqId, 2, otherId, 5, {
      reason: "Same",
      requestId: merged.requestId,
    });
    expect(merged).toMatchObject({ kind: "ok", faqId: otherId, version: 6, number: 4 });

    const split = await action("splitFaqAction")(null, form(valid.splitFaqAction!));
    expect(fns.splitFaq).toHaveBeenCalledWith(proof, caps, faqId, 2, content, {
      reason: "Two questions",
      requestId: split.requestId,
    });
    expect(split).toMatchObject({ kind: "ok", faqId: otherId });
  });
});

describe("a post from another site", () => {
  it.each(kinds)("%s is refused before the session is asked", async (name, change) => {
    requestHeaders = new Headers({ origin: "https://evil.example", host: "127.0.0.1:3100" });
    expect(await action(name)(null, form(valid[name]!))).toEqual({ kind: "forbidden" });
    expect(requireHrAction).not.toHaveBeenCalled();
    expect(fns[change]).not.toHaveBeenCalled();
  });
});

describe("a session the gate refuses", () => {
  it.each(kinds)("%s reads no field and makes no change", async (name, change) => {
    requireHrAction.mockResolvedValue({
      response: NextResponse.json({ error: "forbidden" }, { status: 403 }),
    });
    const data = form(valid[name]!);
    const read = vi.spyOn(data, "get");
    const readAll = vi.spyOn(data, "entries");
    expect(await action(name)(null, data)).toEqual({ kind: "forbidden" });
    expect(fns[change]).not.toHaveBeenCalled();
    // Only the id, for the page a fresh code returns to, is looked at before the gate.
    for (const [field] of read.mock.calls) expect(field).toBe("id");
    expect(readAll).not.toHaveBeenCalled();
  });

  it("asks for a fresh code back on the history page for a restore", async () => {
    requireHrAction.mockResolvedValue({
      response: NextResponse.json({ error: "reauthenticate" }, { status: 403 }),
    });
    const result = await action("restoreFaqAction")(null, form(valid.restoreFaqAction!));
    expect(result).toMatchObject({ kind: "reauthenticate" });
    expect(String(result.to)).toContain(encodeURIComponent(`/admin/faq/${faqId}/history`));
  });

  it("returns a bad id to the list, not to a page made from it", async () => {
    await action("editFaqAction")(null, form({ ...valid.editFaqAction!, id: "../people" }));
    expect(requireHrAction.mock.calls[0]![0]).toMatchObject({ returnTo: "/admin/faq" });
  });
});

describe("a form that does not hold", () => {
  it.each([
    ["an unknown field", { ...valid.createFaqAction, status: "merged" }, "createFaqAction"],
    ["a missing reason", { ...valid.editFaqAction, reason: undefined }, "editFaqAction"],
    ["a bad id", { ...valid.restoreFaqAction, id: "nope" }, "restoreFaqAction"],
    ["a bad version", { ...valid.editFaqAction, version: "0" }, "editFaqAction"],
    ["a bad number", { ...valid.restoreFaqAction, number: "-1" }, "restoreFaqAction"],
    ["a reason on a confirm", { ...valid.confirmFaqAction, reason: "x" }, "confirmFaqAction"],
    ["a bad FAQ to keep", { ...valid.mergeFaqAction, into: "../x" }, "mergeFaqAction"],
    ["a bad kept version", { ...valid.mergeFaqAction, intoVersion: "x" }, "mergeFaqAction"],
    ["a split without phrasings", { ...valid.splitFaqAction, phrasings: "" }, "splitFaqAction"],
    [
      "audiences that are not JSON",
      { ...valid.createFaqAction, audiences: "[" },
      "createFaqAction",
    ],
    ["phrasings that are not a list", { ...valid.editFaqAction, phrasings: "{}" }, "editFaqAction"],
    [
      "a form that is not an id",
      { ...valid.editFaqAction, linkedForm: "/forms/x" },
      "editFaqAction",
    ],
    [
      "a form as an operator",
      { ...valid.createFaqAction, linkedForm: '{"$ne":null}' },
      "createFaqAction",
    ],
    [
      "links that are far too long",
      { ...valid.createFaqAction, linkedSections: `[${"0,".repeat(150_000)}0]` },
      "createFaqAction",
    ],
  ])("is refused for %s, and makes no change", async (_, fields, name) => {
    const defined = Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== undefined),
    ) as Record<string, string>;
    const result = await action(name)(null, form(defined));
    expect(result).toMatchObject({ kind: "invalid" });
    for (const fn of Object.values(fns)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("a refused change", () => {
  it.each([
    ["not_authorized", { kind: "forbidden" }],
    ["invalid_input", { kind: "invalid", message: "Nope." }],
    ["conflict", { kind: "conflict", message: "Nope." }],
    ["not_found", { kind: "not_found" }],
    ["busy", { kind: "busy" }],
    ["unavailable", { kind: "unavailable" }],
  ])("%s becomes its result, logged with the request id only", async (code, expected) => {
    fns.editFaq.mockRejectedValue(new FaqChangeRefused(code, "Nope."));
    const result = await action("editFaqAction")(null, form(valid.editFaqAction!));
    expect(result).toEqual(expected);
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0]!)).toMatchObject({ action: "editFaq", outcome: code });
    expect(logged[0]).not.toContain("Nope.");
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it.each(kinds)(
    "%s asks for a new code when the code runs out after the session's check",
    async (name, change) => {
      requireHrAction.mockResolvedValueOnce({
        response: NextResponse.json({ error: "reauthenticate" }, { status: 403 }),
      });
      const asked = await action(name)(null, form(valid[name]!));
      fns[change].mockImplementationOnce(async () => {
        throw new FreshProofExpired(requireHrAction.mock.calls.at(-1)![0].returnTo);
      });
      const ranOut = await action(name)(null, form(valid[name]!));
      expect(ranOut).toEqual(asked);
      expect(ranOut).toMatchObject({ kind: "reauthenticate" });
      expect(revalidatePath).not.toHaveBeenCalled();
    },
  );

  it("still says unavailable for a proof refused for anything but its age", async () => {
    fns.editFaq.mockRejectedValue(new TypeError("The fresh proof belongs to another account."));
    expect(await action("editFaqAction")(null, form(valid.editFaqAction!))).toEqual({
      kind: "unavailable",
    });
  });

  it("an unexpected failure is unavailable, and nothing of it reaches the form", async () => {
    fns.restoreFaq.mockRejectedValue(new Error("connection string leaked"));
    const result = await action("restoreFaqAction")(null, form(valid.restoreFaqAction!));
    expect(result).toEqual({ kind: "unavailable" });
    expect(logged.join("")).not.toContain("leaked");
  });
});

describe("answering a question group", () => {
  const groupId = "3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c";
  const groupPage = `/admin/questions/${groupId}/answer`;
  const answer = (fields: Record<string, string>) =>
    action("answerGroupAction")(null, form({ groupId, ...fields }));
  const reach = { told: 6, notTold: 0 };

  beforeEach(() => {
    fns.answerGroup.mockResolvedValue({ faqId, version: 1, number: 1, reach });
    getFaqForEdit.mockReset();
  });

  it("answers with a new FAQ, passing the proof, the content and the request id", async () => {
    const result = await answer(posted);
    expect(fns.answerGroup).toHaveBeenCalledWith(
      proof,
      caps,
      groupId,
      { faq: content },
      {
        requestId: result.requestId,
      },
    );
    expect(result).toMatchObject({ kind: "ok", faqId, version: 1, number: 1, reach });
    expect(requireHrAction.mock.calls[0]![0]).toEqual({ freshWithin: 307, returnTo: groupPage });
    expect(revalidatePath).toHaveBeenCalledWith("/admin/inbox");
  });

  it("answers with a new version of an existing FAQ at the version it was opened at", async () => {
    const result = await answer({ id: faqId, version: "4", ...posted, reason: "Covers the group" });
    expect(fns.answerGroup).toHaveBeenCalledWith(
      proof,
      caps,
      groupId,
      { faqId, version: 4, faq: content, reason: "Covers the group" },
      { requestId: result.requestId },
    );
  });

  it("refuses a group id that isn't one, and returns to the inbox for a code", async () => {
    const bad = await action("answerGroupAction")(null, form({ groupId: "nope", ...posted }));
    expect(bad).toMatchObject({ kind: "invalid", field: "groupId" });
    expect(requireHrAction.mock.calls.at(-1)![0]).toEqual({
      freshWithin: 307,
      returnTo: "/admin/inbox",
    });
    expect(fns.answerGroup).not.toHaveBeenCalled();
  });

  it("says when the group was resolved first, apart from an FAQ that changed", async () => {
    fns.answerGroup.mockRejectedValueOnce(new FaqChangeRefused("group_resolved", "Resolved."));
    expect(await answer(posted)).toEqual({ kind: "group_resolved" });
    expect(getFaqForEdit).not.toHaveBeenCalled();
  });

  it("gives the FAQ's current version when the FAQ it edits changed, and never moves to it", async () => {
    fns.answerGroup.mockRejectedValueOnce(new FaqChangeRefused("conflict", "Changed."));
    getFaqForEdit.mockResolvedValueOnce({ id: faqId, version: 6, status: "active" });
    const edited = { id: faqId, version: "4", ...posted, reason: "Covers it" };
    expect(await answer(edited)).toEqual({
      kind: "conflict",
      message: "Changed.",
      latestVersion: 6,
    });
    expect(getFaqForEdit).toHaveBeenCalledWith(caps, faqId);
    expect(fns.answerGroup).toHaveBeenCalledTimes(1);

    // A merged FAQ can't be saved against, and a failed read says nothing more.
    fns.answerGroup.mockRejectedValueOnce(new FaqChangeRefused("conflict", "Changed."));
    getFaqForEdit.mockResolvedValueOnce({ id: faqId, version: 7, status: "merged" });
    expect(await answer(edited)).toEqual({ kind: "conflict", message: "Changed." });
    fns.answerGroup.mockRejectedValueOnce(new FaqChangeRefused("conflict", "Changed."));
    getFaqForEdit.mockRejectedValueOnce(new Error("down"));
    expect(await answer(edited)).toEqual({ kind: "conflict", message: "Changed." });
  });

  it("refuses a post from another site before asking the session", async () => {
    requestHeaders = new Headers({ origin: "https://elsewhere.example", host: "127.0.0.1:3100" });
    expect(await answer(posted)).toEqual({ kind: "forbidden" });
    expect(requireHrAction).not.toHaveBeenCalled();
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
