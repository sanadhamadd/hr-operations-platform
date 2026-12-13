import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { actionFields, resultMessages, type ActionResult } from "@/app/admin/people/action-results";
import { freshChanges } from "@/lib/data/access/people-changes";

// The form state is set by each test, so a result can be rendered without posting anything.
const state = vi.hoisted(() => ({ result: null as unknown, pending: false }));
vi.mock("server-only", () => ({}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useActionState: () => [state.result, () => undefined, state.pending],
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("@/app/admin/people/actions", () => ({
  changeManagerAction: vi.fn(),
  disableAction: vi.fn(),
  enableAction: vi.fn(),
  inviteAction: vi.fn(),
  returnPersonAction: vi.fn(),
  setRoleAction: vi.fn(),
  terminateAction: vi.fn(),
}));

const forms = await import("./forms");
const { freshNotice } = await import("./fresh-form");

const personId = "64b7f0c2a1b2c3d4e5f60710";
const otherId = "64b7f0c2a1b2c3d4e5f60711";
const accountId = "0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9";
const page = `/admin/people/${personId}/account`;
const reassignHref = `${page}?pick=reassignTo`;
const account = { personId, accountId, version: 4, page };

const rendered: Record<keyof typeof forms.freshSeconds, () => ReactElement> = {
  invite: () => <forms.InviteForm personId={personId} page={page} />,
  setRole: () => (
    <forms.RoleForm {...account} role="manager" reassignTo={otherId} reassignHref={reassignHref} />
  ),
  disable: () => (
    <forms.DisableForm {...account} reassignTo={otherId} reassignHref={reassignHref} />
  ),
  enable: () => <forms.EnableForm {...account} />,
  changeManager: () => (
    <forms.ManagerForm personId={personId} version={4} managerId={otherId} page={page} />
  ),
  terminate: () => (
    <forms.TerminateForm
      personId={personId}
      version={4}
      reassignTo={otherId}
      reassignHref={reassignHref}
      page={page}
    />
  ),
  returnPerson: () => (
    <forms.ReturnForm personId={personId} version={4} managerId={otherId} page={page} />
  ),
};
const names = Object.keys(rendered) as (keyof typeof rendered)[];

const namesIn = (html: string) =>
  [...html.matchAll(/<(?:input|select)[^>]*\sname="([^"]+)"/g)].map((match) => match[1]).sort();
const visible = (html: string) => html.replaceAll("<!-- -->", "");

beforeEach(() => {
  state.result = null;
  state.pending = false;
});

describe("the account and status forms", () => {
  it.each(names)("%s sends exactly the fields its action reads", (name) => {
    const expected = actionFields[name].map((field) => field.replace(/\?$/, "")).sort();
    expect(namesIn(renderToStaticMarkup(rendered[name]()))).toEqual(expected);
  });

  it("leave out an optional person nobody chose", () => {
    const html = renderToStaticMarkup(
      <forms.DisableForm {...account} reassignHref={reassignHref} />,
    );
    expect(namesIn(html)).toEqual(["accountId", "id", "version"]);
  });

  it("state the same code window as the service's table, which decides", () => {
    for (const name of names) {
      expect(forms.freshSeconds[name], name).toBe(freshChanges[name]);
      expect(visible(renderToStaticMarkup(rendered[name]()))).toContain(
        freshNotice(freshChanges[name]),
      );
    }
    expect(freshNotice(60)).toContain("60 seconds");
    expect(freshNotice(300)).toContain("5 minutes");
  });

  it("never offer the hr role, and leave an hr member's role unchosen", () => {
    const html = renderToStaticMarkup(
      <forms.RoleForm {...account} role="hr" reassignHref={reassignHref} />,
    );
    expect(html).not.toContain('value="hr"');
    expect(html).toContain('value="employee"');
    expect(html).toContain('value="manager"');
    expect(html).not.toMatch(/<option value="(employee|manager)" selected/);
  });

  it("keep the button of a change that ends access disabled until the box is ticked", () => {
    for (const name of ["disable", "terminate"] as const) {
      const html = renderToStaticMarkup(rendered[name]());
      expect(html, name).toMatch(/<input type="checkbox"(?![^>]*name=)/);
      expect(html, name).toMatch(/<button type="submit" disabled="">/);
    }
    for (const name of ["invite", "setRole", "enable", "changeManager", "returnPerson"] as const) {
      expect(renderToStaticMarkup(rendered[name]()), name).not.toContain("checkbox");
    }
  });

  it("render each refusal's own words", () => {
    const kinds = Object.keys(resultMessages).filter(
      (kind) => !["ok", "invalid", "conflict", "reauthenticate"].includes(kind),
    ) as ActionResult["kind"][];
    for (const kind of kinds) {
      state.result = { kind, requestId: "req-1" };
      expect(visible(renderToStaticMarkup(rendered.disable())), kind).toContain(
        resultMessages[kind].replaceAll("'", "&#x27;"),
      );
    }
  });

  it("link a code request to exactly the address the action returned", () => {
    state.result = { kind: "reauthenticate", to: "/auth/two-factor?reason=fresh&returnTo=%2Fx" };
    expect(renderToStaticMarkup(rendered.enable())).toContain(
      'href="/auth/two-factor?reason=fresh&amp;returnTo=%2Fx"',
    );
  });

  it("show the request id for a partly finished change, so the command line can finish it", () => {
    for (const kind of ["account_pending", "ban_pending", "auth_failed"]) {
      state.result = { kind, requestId: "1f6d2c1e-0000-4000-8000-000000000001" };
      expect(visible(renderToStaticMarkup(rendered.disable())), kind).toContain(
        "Request id: <code>1f6d2c1e-0000-4000-8000-000000000001</code>",
      );
    }
  });

  it("offer to choose who the reports move to when the service asks", () => {
    state.result = { kind: "needs_reassignment" };
    expect(renderToStaticMarkup(rendered.terminate())).toContain(`href="${reassignHref}"`);
  });

  it("disable the button while the change is sent", () => {
    state.pending = true;
    expect(renderToStaticMarkup(rendered.enable())).toMatch(/disabled="">Saving…/);
  });

  it("import nothing from the server, the session or the data layer", () => {
    const folder = join(process.cwd(), "src/components/people/account");
    for (const file of readdirSync(folder).filter((name) => !name.includes(".test."))) {
      const source = readFileSync(join(folder, file), "utf8");
      expect(source, file).not.toMatch(/@\/lib\/(data|auth)|server-only/);
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
