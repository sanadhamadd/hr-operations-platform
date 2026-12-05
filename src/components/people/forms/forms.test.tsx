import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { actionFields, type ActionResult } from "@/app/admin/people/action-results";

// The form state is set by each test, so a result can be rendered without posting anything.
const state = vi.hoisted(() => ({ result: null as unknown, pending: false }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useActionState: () => [state.result, () => undefined, state.pending],
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("@/app/admin/people/actions", () => ({
  createPersonAction: vi.fn(),
  updateDetailsAction: vi.fn(),
  updateOrganisationAction: vi.fn(),
  setLeaveAction: vi.fn(),
}));

const { CreateForm, DetailsForm, LeaveForm, OrganisationForm } = await import("./forms");
const { FormResult } = await import("./form-result");

const id = "64b7f0c2a1b2c3d4e5f60710";
const departments = [{ value: "64b7f0c2a1b2c3d4e5f60720", label: "Payroll" }];
const locations = [{ value: "64b7f0c2a1b2c3d4e5f60730", label: "Dublin" }];

const forms = {
  updateDetails: () => (
    <DetailsForm
      id={id}
      version={3}
      name={{ given: "Morgan", family: "Hale" }}
      jobTitle="Accountant"
    />
  ),
  updateOrganisation: () => (
    <OrganisationForm
      id={id}
      version={3}
      departments={departments}
      locations={locations}
      current={{ startDate: "2026-01-05" }}
    />
  ),
  setLeave: () => <LeaveForm id={id} version={3} onLeave={false} />,
  createPerson: () => <CreateForm managerId={id} departments={departments} locations={locations} />,
};

const namesIn = (html: string) =>
  [...html.matchAll(/<(?:input|select)[^>]*\sname="([^"]+)"/g)].map((match) => match[1]).sort();

beforeEach(() => {
  state.result = null;
  state.pending = false;
});

describe("the people forms", () => {
  it.each(Object.keys(forms) as (keyof typeof forms)[])(
    "%s sends exactly the fields its action reads",
    (name) => {
      const expected = actionFields[name].map((field) => field.replace(/\?$/, "")).sort();
      expect(namesIn(renderToStaticMarkup(forms[name]()))).toEqual(expected);
    },
  );

  it("carry the record's id and version, and the leave form only its fixed change", () => {
    const html = renderToStaticMarkup(forms.setLeave());
    expect(html).toContain(`name="id" value="${id}"`);
    expect(html).toContain('name="version" value="3"');
    expect(html).toContain('name="leave" value="start"');
    expect(html).toContain("Put on leave");
    expect(renderToStaticMarkup(<LeaveForm id={id} version={4} onLeave />)).toContain(
      "Return from leave",
    );
  });

  it("disable the button while a change is sent", () => {
    state.pending = true;
    expect(renderToStaticMarkup(forms.updateDetails())).toMatch(/<button[^>]*disabled/);
  });

  it("show an invalid field's message on the field, and keep the entries", () => {
    state.result = { kind: "invalid", field: "jobTitle", message: "This field is required." };
    const html = renderToStaticMarkup(forms.updateDetails());
    expect(html).toMatch(/<input id="field-jobTitle"[^>]*aria-invalid="true"/);
    expect(html).toContain('id="field-jobTitle-error"');
    expect(html).toContain('value="Morgan"');
    expect(html.match(/role="alert"/g)).toHaveLength(1);
  });

  it("show an invalid result for a field the form does not render at the top", () => {
    state.result = { kind: "invalid", field: "version", message: "Check this field." };
    expect(renderToStaticMarkup(forms.updateDetails())).toMatch(
      /^<form[^>]*><div role="alert" class="[^"]*"><p>Check this field.<\/p>/,
    );
  });
});

describe("a refused change's message", () => {
  const page = `/admin/people/${id}/edit/details`;
  const render = (result: ActionResult) =>
    renderToStaticMarkup(<FormResult result={result} page={page} fields={["jobTitle"]} />);
  const back = encodeURIComponent(page);

  it.each([
    [{ kind: "signed-out" }, `/auth/login?returnTo=${back}`],
    [{ kind: "second-factor" }, `/auth/two-factor?returnTo=${back}`],
    [{ kind: "reauthenticate", to: "/auth/two-factor?reason=fresh" }, "reason=fresh"],
    [{ kind: "conflict", message: "The person was changed by someone else." }, `href="${page}"`],
    [{ kind: "not_found" }, 'href="/admin/people"'],
  ] as [ActionResult, string][])("%o links where it helps", (result, link) => {
    const html = render(result);
    expect(html).toContain('role="alert"');
    expect(html).toContain(link);
  });

  it.each(["forbidden", "busy", "unavailable", "self_change"] as const)(
    "%s shows its message and no server detail",
    (kind) => {
      expect(render({ kind } as ActionResult)).toMatch(
        /^<div role="alert" class="[^"]*"><p>[^<]+<\/p><\/div>$/,
      );
    },
  );

  it("names a duplicate field in words, never the value", () => {
    expect(
      render({ kind: "conflict", message: "Another record already has this employeeNumber." }),
    ).toContain("Another record already has this employee number. Your entries are kept");
  });

  it("is empty with no result or a saved one", () => {
    expect(render(null as unknown as ActionResult)).toBe("");
    expect(render({ kind: "ok", requestId: "r" })).toBe("");
  });
});

describe("the forms' imports", () => {
  it("reach no data layer, session or server module", () => {
    const folder = join(process.cwd(), "src/components/people/forms");
    const sources = readdirSync(folder).filter(
      (file) => /\.tsx?$/.test(file) && !file.includes(".test."),
    );
    expect(sources.length).toBeGreaterThan(2);
    for (const file of sources) {
      const imports = [...readFileSync(join(folder, file), "utf8").matchAll(/from "([^"]+)"/g)].map(
        (match) => match[1],
      );
      for (const module of imports) {
        expect(module, `${file} imports ${module}`).toMatch(
          /^(react|next\/navigation|next\/link|@\/app\/admin\/people\/(action-results|actions)|\.\/[\w.-]+)$/,
        );
      }
    }
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
