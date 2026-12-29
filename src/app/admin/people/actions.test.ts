import { readFileSync } from "node:fs";
import { join } from "node:path";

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
  class ChangeRefused extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly requestId?: string,
    ) {
      super(message);
    }
  }
  const names = [
    "createPerson",
    "updateDetails",
    "updateOrganisation",
    "setLeave",
    "changeManager",
    "terminate",
    "returnPerson",
    "transferRoot",
    "setRole",
    "invite",
    "disable",
    "enable",
  ] as const;
  const fns = Object.fromEntries(names.map((name) => [name, vi.fn()])) as Record<
    (typeof names)[number],
    ReturnType<typeof vi.fn>
  >;
  return { ChangeRefused, fns };
});
vi.mock("@/lib/data/access/people-changes", () => ({
  ChangeRefused: changes.ChangeRefused,
  freshChanges: {
    changeManager: 300,
    terminate: 300,
    returnPerson: 300,
    transferRoot: 60,
    setRole: 300,
    invite: 300,
    disable: 300,
    enable: 60,
  },
  ...changes.fns,
}));

const actions = await import("./actions");
const { fns, ChangeRefused } = changes;

const personId = "64b7f0c2a1b2c3d4e5f60710";
const otherId = "64b7f0c2a1b2c3d4e5f60711";
const viewerId = "00000000-0000-4000-8000-0000000000e1";
const accountId = "00000000-0000-4000-8000-0000000000e9";
const caps = { personId: "64b7f0c2a1b2c3d4e5f60799", authUserId: viewerId };
const proof = { authUserId: viewerId, at: 1 };

const form = (fields: Record<string, string | string[]>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    for (const one of Array.isArray(value) ? value : [value]) data.append(name, one);
  }
  return data;
};

/** A complete, valid form for each action. */
const valid: Record<string, Record<string, string>> = {
  createPersonAction: {
    employeeNumber: "E-1001",
    workEmail: "sam.new@example.com",
    givenName: "Sam",
    familyName: "New",
    jobTitle: "Analyst",
    departmentId: otherId,
    locationId: otherId,
    startDate: "2027-01-04",
    managerId: otherId,
    employmentStatus: "active",
  },
  updateDetailsAction: {
    id: personId,
    version: "3",
    givenName: "Sam",
    familyName: "Lee",
    jobTitle: "Analyst",
  },
  updateOrganisationAction: {
    id: personId,
    version: "3",
    departmentId: otherId,
    locationId: otherId,
    startDate: "2026-02-02",
  },
  setLeaveAction: { id: personId, version: "3", leave: "start" },
  changeManagerAction: { id: personId, version: "3", managerId: otherId },
  terminateAction: { id: personId, version: "3", leftOn: "2027-03-31" },
  returnPersonAction: { id: personId, version: "3", status: "active", managerId: otherId },
  transferRootAction: { id: personId, version: "3", rootVersion: "7" },
  setRoleAction: { id: personId, accountId, version: "2", role: "manager" },
  inviteAction: { id: personId, role: "employee" },
  disableAction: { id: personId, accountId, version: "2" },
  enableAction: { id: personId, accountId, version: "2" },
};

/** The change each action makes, and its window when it needs a fresh code. */
const kinds: [string, keyof typeof fns, number | null][] = [
  ["createPersonAction", "createPerson", null],
  ["updateDetailsAction", "updateDetails", null],
  ["updateOrganisationAction", "updateOrganisation", null],
  ["setLeaveAction", "setLeave", null],
  ["changeManagerAction", "changeManager", 300],
  ["terminateAction", "terminate", 300],
  ["returnPersonAction", "returnPerson", 300],
  ["transferRootAction", "transferRoot", 60],
  ["setRoleAction", "setRole", 300],
  ["inviteAction", "invite", 300],
  ["disableAction", "disable", 300],
  ["enableAction", "enable", 60],
];

type Action = (previous: null, data: FormData) => Promise<Record<string, unknown>>;
const action = (name: string) => (actions as unknown as Record<string, Action>)[name]!;

const sameSite = () =>
  new Headers({
    origin: "http://127.0.0.1:3100",
    host: "127.0.0.1:3100",
    "sec-fetch-site": "same-origin",
  });

const allowed = () => ({ viewer: { userId: viewerId }, capabilities: caps, proof });
const refusedWith = (status: number, body: unknown) => ({
  response: NextResponse.json(body, { status }),
});

let logged: string[];

beforeEach(() => {
  requestHeaders = sameSite();
  requireHrAction.mockReset().mockResolvedValue(allowed());
  revalidatePath.mockReset();
  for (const fn of Object.values(fns)) fn.mockReset().mockResolvedValue({ version: 4 });
  fns.createPerson.mockResolvedValue({ personId: otherId, version: 1, requestId: "r" });
  logged = [];
  vi.spyOn(console, "warn").mockImplementation((line: unknown) => void logged.push(String(line)));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("each HR people action", () => {
  it.each(kinds)("%s makes its one change when everything is in order", async (name, change) => {
    const result = await action(name)(null, form(valid[name]!));
    expect(result).toMatchObject({ kind: "ok" });
    expect(fns[change]).toHaveBeenCalledTimes(1);
    expect(revalidatePath).toHaveBeenCalledWith("/admin/people", "layout");
  });

  it.each(kinds)("%s asks the session for its own window", async (name, _change, window) => {
    await action(name)(null, form(valid[name]!));
    const [options] = requireHrAction.mock.calls[0]!;
    if (window === null) expect(options.freshWithin).toBeUndefined();
    else expect(options.freshWithin).toBe(window);
  });

  it.each(kinds)("%s passes the proof to a sensitive change", async (name, change, window) => {
    await action(name)(null, form(valid[name]!));
    const [first] = fns[change].mock.calls[0]!;
    expect(first).toBe(window === null ? caps : proof);
  });

  it("gives create's new person id back to the form", async () => {
    const result = await action("createPersonAction")(null, form(valid.createPersonAction!));
    expect(result).toMatchObject({ kind: "ok", personId: otherId, version: 1 });
  });
});

describe("a post from another site", () => {
  it.each([
    ["no Origin", new Headers({ host: "127.0.0.1:3100" })],
    ["a foreign Origin", new Headers({ origin: "https://evil.example", host: "127.0.0.1:3100" })],
    [
      "a cross-site fetch",
      new Headers({
        origin: "http://127.0.0.1:3100",
        host: "127.0.0.1:3100",
        "sec-fetch-site": "cross-site",
      }),
    ],
  ])("with %s is refused before the session is asked, by every action", async (_case, sent) => {
    for (const [name, change] of kinds) {
      requestHeaders = sent;
      requireHrAction.mockClear();
      expect(await action(name)(null, form(valid[name]!)), name).toEqual({ kind: "forbidden" });
      expect(requireHrAction, name).not.toHaveBeenCalled();
      expect(fns[change], name).not.toHaveBeenCalled();
    }
  });
});

describe("the session's refusal", () => {
  it.each([
    [401, { error: "unauthenticated" }, { kind: "signed-out" }],
    [503, { error: "unavailable" }, { kind: "unavailable" }],
    [403, { error: "second-factor" }, { kind: "second-factor" }],
    [403, { error: "forbidden" }, { kind: "forbidden" }],
  ])("%s %j becomes %j", async (status, body, expected) => {
    requireHrAction.mockResolvedValue(refusedWith(status, body));
    expect(await action("terminateAction")(null, form(valid.terminateAction!))).toEqual(expected);
  });

  it("comes before the form is read: a malformed form from a refused caller is just refused", async () => {
    requireHrAction.mockResolvedValue(refusedWith(403, { error: "forbidden" }));
    for (const [name, change] of kinds) {
      const malformed = form({
        id: "x",
        status: "terminated",
        actorId: viewerId,
        version: ["1", "2"],
      });
      expect(await action(name)(null, malformed), name).toEqual({ kind: "forbidden" });
      expect(fns[change], name).not.toHaveBeenCalled();
    }
  });

  it("asks for a code with a challenge that returns to the form's page, whatever the response says", async () => {
    requireHrAction.mockResolvedValue(
      refusedWith(403, { error: "reauthenticate", to: "https://evil.example/" }),
    );
    expect(await action("disableAction")(null, form(valid.disableAction!))).toEqual({
      kind: "reauthenticate",
      to: `/auth/two-factor?reason=fresh&returnTo=%2Fadmin%2Fpeople%2F${personId}`,
    });
    const [options] = requireHrAction.mock.calls[0]!;
    expect(options.returnTo).toBe(`/admin/people/${personId}`);
  });

  it("returns to the directory when the id field is not a record id", async () => {
    requireHrAction.mockResolvedValue(refusedWith(403, { error: "reauthenticate" }));
    const forged = { ...valid.disableAction!, id: "//evil.example" };
    expect(await action("disableAction")(null, form(forged))).toEqual({
      kind: "reauthenticate",
      to: "/auth/two-factor?reason=fresh&returnTo=%2Fadmin%2Fpeople",
    });
  });

  it("asks for a new code when the code runs out after the session's check, as for an old one", async () => {
    for (const [name, change, window] of kinds) {
      if (window === null) continue;
      requireHrAction.mockResolvedValueOnce(refusedWith(403, { error: "reauthenticate" }));
      const asked = await action(name)(null, form(valid[name]!));
      // The proof carries the page the session was asked to return to; the data layer refuses it.
      fns[change].mockImplementationOnce(async () => {
        throw new FreshProofExpired(requireHrAction.mock.calls.at(-1)![0].returnTo);
      });
      revalidatePath.mockClear();
      const ranOut = await action(name)(null, form(valid[name]!));
      expect(ranOut, name).toEqual(asked);
      expect(ranOut, name).toMatchObject({ kind: "reauthenticate" });
      expect(revalidatePath, name).not.toHaveBeenCalled();
    }
  });

  it("still says unavailable for a proof refused for anything but its age", async () => {
    fns.terminate.mockRejectedValue(
      new TypeError("A fresh proof from requireHrAction is required."),
    );
    expect(await action("terminateAction")(null, form(valid.terminateAction!))).toEqual({
      kind: "unavailable",
    });
  });

  it("is logged with the action and outcome only", async () => {
    requireHrAction.mockResolvedValue(refusedWith(403, { error: "second-factor" }));
    await action("terminateAction")(null, form(valid.terminateAction!));
    expect(logged.map((line) => JSON.parse(line))).toEqual([
      { event: "hr-action", action: "terminate", outcome: "second-factor" },
    ]);
  });
});

describe("a form that does not fit its action", () => {
  it.each([
    ["a status sent to terminate", "terminateAction", { status: "active" }],
    [
      "a status sent to the details form",
      "updateDetailsAction",
      { employmentStatus: "terminated" },
    ],
    ["termination asked of the leave form", "setLeaveAction", { leave: "terminated" }],
    ["role hr asked of setRole", "setRoleAction", { role: "hr" }],
    ["role hr asked of invite", "inviteAction", { role: "hr" }],
    ["an actor field", "disableAction", { actorId: viewerId }],
    ["a malformed version", "enableAction", { version: "1e3" }],
    ["a malformed date", "terminateAction", { leftOn: "31/03/2027" }],
    ["a returning person sent on to terminated", "returnPersonAction", { status: "terminated" }],
  ])("refuses %s as invalid and changes nothing", async (_case, name, extra) => {
    const result = await action(name)(null, form({ ...valid[name]!, ...extra }));
    expect(result).toMatchObject({ kind: "invalid" });
    for (const fn of Object.values(fns)) expect(fn).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("refuses a field sent twice and a missing required field, naming the field only", async () => {
    const twice = form({ ...valid.setLeaveAction!, leave: ["start", "end"] });
    expect(await action("setLeaveAction")(null, twice)).toEqual({
      kind: "invalid",
      field: "leave",
      message: "This field was sent twice.",
    });
    const missing = { ...valid.updateDetailsAction! };
    delete missing.jobTitle;
    expect(await action("updateDetailsAction")(null, form(missing))).toEqual({
      kind: "invalid",
      field: "jobTitle",
      message: "This field is required.",
    });
  });

  it("ignores the fields Next.js adds to a submitted form", async () => {
    const data = form({ ...valid.setLeaveAction!, $ACTION_REF_1: "", $ACTION_KEY: "k" });
    expect(await action("setLeaveAction")(null, data)).toMatchObject({ kind: "ok" });
  });

  it("sends the leave form's fixed direction, never a status", async () => {
    await action("setLeaveAction")(null, form({ ...valid.setLeaveAction!, leave: "end" }));
    expect(fns.setLeave).toHaveBeenCalledWith(caps, personId, 3, false, {
      requestId: expect.any(String),
    });
  });
});

describe("a change to the acting member's own account or record", () => {
  it.each([
    ["setRoleAction", { accountId: viewerId }],
    ["disableAction", { accountId: viewerId }],
    ["terminateAction", { id: caps.personId }],
  ])("%s refuses it before calling the service", async (name, own) => {
    const result = await action(name)(null, form({ ...valid[name]!, ...own }));
    expect(result).toEqual({ kind: "self_change" });
    for (const fn of Object.values(fns)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("the service's answers", () => {
  it.each([
    ["not_authorized", { kind: "forbidden" }],
    ["invalid_input", { kind: "invalid", message: "m" }],
    ["invalid_reference", { kind: "invalid", message: "m" }],
    ["conflict", { kind: "conflict", message: "m" }],
    ["not_found", { kind: "not_found" }],
    ["reports_need_manager", { kind: "needs_reassignment" }],
    ["revoke_first", { kind: "revoke_first" }],
    ["last_people_manager", { kind: "last_people_manager" }],
    ["self_change", { kind: "self_change" }],
    ["root_change", { kind: "root_change" }],
    ["busy", { kind: "busy" }],
    ["unavailable", { kind: "unavailable" }],
    ["account_pending", { kind: "account_pending", requestId: "req-1" }],
    ["ban_pending", { kind: "ban_pending", requestId: "req-1" }],
    ["auth_failed", { kind: "auth_failed", requestId: "req-1" }],
  ])("%s becomes %j, without a page refresh", async (code, expected) => {
    fns.disable.mockRejectedValue(new ChangeRefused(code, "m", "req-1"));
    expect(await action("disableAction")(null, form(valid.disableAction!))).toEqual(expected);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("hides any other error behind unavailable, logging the request id and no value", async () => {
    const sentinels = ["mongodb://hr-people-admin:SENTINEL-PASSWORD@db", "sb_secret_SENTINEL"];
    fns.terminate.mockRejectedValue(new Error(`failed with ${sentinels.join(" and ")}`));
    const result = await action("terminateAction")(null, form(valid.terminateAction!));
    expect(result).toEqual({ kind: "unavailable" });
    expect(logged).toHaveLength(1);
    const line = JSON.parse(logged[0]!);
    expect(line).toEqual({
      event: "hr-action",
      action: "terminate",
      outcome: "failed",
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    for (const sentinel of sentinels) {
      expect(JSON.stringify(result)).not.toContain(sentinel);
      expect(logged[0]).not.toContain(sentinel);
    }
  });

  it("gives every change of one submission the same new request id", async () => {
    await action("terminateAction")(null, form(valid.terminateAction!));
    const [, , , , , options] = fns.terminate.mock.calls[0]!;
    expect(options.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("the module the forms import", () => {
  it("loads nothing from the server, the session or the data layer", () => {
    const source = readFileSync(
      join(process.cwd(), "src/app/admin/people/action-results.ts"),
      "utf8",
    );
    const imports = [...source.matchAll(/\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)/g)];
    expect(imports).toEqual([]);
  });

  it("is never posted to from another origin: next.config.ts leaves allowedOrigins unset", () => {
    const config = readFileSync(join(process.cwd(), "next.config.ts"), "utf8");
    expect(config).not.toMatch(/allowedOrigins|serverActions/);
  });

  it("exports only the actions from the actions file", () => {
    expect(Object.keys(actions).sort()).toEqual(kinds.map(([name]) => name).sort());
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
