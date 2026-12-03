import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { anonymisedLabel, displayName } from "./format";
import { HistoryList, type HistoryEvent } from "./history-list";
import { PersonList, type PersonRow } from "./person-list";

const department = "64b7f0c2a1b2c3d4e5f60701";
const location = "64b7f0c2a1b2c3d4e5f60702";
const org = {
  departments: new Map([[department, "Finance <b>&</b> Payroll"]]),
  locations: new Map([[location, "Dublin"]]),
};
const person = (fields: Partial<PersonRow> = {}): PersonRow => ({
  id: "64b7f0c2a1b2c3d4e5f60710",
  name: { given: "Morgan", family: "Hale" },
  jobTitle: "Accountant",
  departmentId: department,
  locationId: location,
  employmentStatus: "active",
  ...fields,
});
const sentinel = "SENTINEL-4f1c";

describe("PersonList", () => {
  it("shows the anonymised label in place of a name, with the badge", () => {
    const html = renderToStaticMarkup(
      <PersonList
        people={[person({ name: undefined, jobTitle: undefined, anonymisedAt: new Date() })]}
        org={org}
      />,
    );
    expect(html.match(new RegExp(anonymisedLabel, "g"))).toHaveLength(2);
  });

  it("draws the badge from anonymisedAt only, not from a missing name", () => {
    const html = renderToStaticMarkup(
      <PersonList people={[person({ name: undefined })]} org={org} />,
    );
    expect(html).not.toContain('class="badge');
    expect(html.match(/badge/g)).toBeNull();
  });

  it("keeps a leaver's name, with the leaving date and badge", () => {
    const html = renderToStaticMarkup(
      <PersonList
        people={[person({ employmentStatus: "terminated", leftOn: new Date("2026-06-30") })]}
        org={org}
      />,
    );
    expect(html).toContain("<bdi>Morgan Hale</bdi>");
    expect(html).toContain("Left on 2026-06-30");
    expect(html).not.toContain(anonymisedLabel);
  });

  it("renders names and org names as escaped text inside bdi, linking without a Referer", () => {
    const html = renderToStaticMarkup(
      <PersonList
        people={[person({ name: { given: "<script>x</script>", family: "‮Hale" } })]}
        org={org}
      />,
    );
    expect(html).not.toContain("<script>");
    expect(html).toContain("<bdi>&lt;script&gt;x&lt;/script&gt; ‮Hale</bdi>");
    expect(html).toContain("<bdi>Finance &lt;b&gt;&amp;&lt;/b&gt; Payroll</bdi>");
    expect(html).toContain('rel="noreferrer"');
  });

  it("names a preferred name with the given name", () => {
    expect(displayName({ name: { given: "Alexandra", family: "Hale", preferred: "Sasha" } })).toBe(
      "Sasha Hale (Alexandra)",
    );
  });
});

const event = (fields: Partial<HistoryEvent> = {}): HistoryEvent => ({
  id: "64b7f0c2a1b2c3d4e5f60799",
  at: new Date("2026-11-30T09:15:00Z"),
  action: "person.update",
  actor: { kind: "person", personId: "64b7f0c2a1b2c3d4e5f60720", authUserId: sentinel, role: "hr" },
  target: { type: "person", id: "64b7f0c2a1b2c3d4e5f60710" },
  before: { version: 1, employmentStatus: "active" },
  after: { version: 2, employmentStatus: "terminated", changed: ["employmentStatus"] },
  ...fields,
});
const render = (events: HistoryEvent[]) =>
  renderToStaticMarkup(<HistoryList events={events} org={org} />);

describe("HistoryList", () => {
  it("shows allowed fields as words, and the actor as a link by id only", () => {
    const html = render([event()]);
    expect(html).toContain("Person changed");
    expect(html).toContain("Employment status: Active → Left");
    expect(html).toContain("Version: 1 → 2");
    expect(html).toContain('href="/admin/people/64b7f0c2a1b2c3d4e5f60720"');
    expect(html).toContain("2026-11-30 09:15 UTC");
    expect(html).not.toContain(sentinel);
  });

  it("never shows an unlisted field's name or value", () => {
    const html = render([
      event({
        before: { version: 1, [`${sentinel}-key`]: "a" },
        after: {
          version: 2,
          factorIds: [sentinel],
          requestId: sentinel,
          authUserId: sentinel,
          nested: { value: sentinel },
          changed: ["authUserId", `${sentinel}-field`],
        },
      }),
    ]);
    expect(html).not.toContain(sentinel);
    expect(html).toContain("Other details changed");
    expect(html).toContain("Changed: Account link");
  });

  it("never shows a membership event's target id", () => {
    const html = render([
      event({
        action: "membership.status",
        target: { type: "membership", id: sentinel },
        before: { role: "manager", status: "active", version: 3 },
        after: { role: "manager", status: "disabled", version: 4 },
      }),
    ]);
    expect(html).not.toContain(sentinel);
    expect(html).toContain("Account status: Active → Disabled");
    expect(html).toContain("Role: Manager → Manager");
  });

  it.each([
    [{ kind: "cli", operator: sentinel }, "Command line"],
    [{ kind: "service", name: sentinel }, "System"],
    [{ kind: "person", personId: `${sentinel}<b>` }, "System"],
    [null, "System"],
  ])("shows actor %j as %s", (actor, label) => {
    const html = render([event({ actor: actor as never })]);
    expect(html).toContain(`by ${label}`);
    expect(html).not.toContain(sentinel);
  });

  it("shows department names escaped, unknown values as unknown, and an unknown action as a change", () => {
    const html = render([
      event({
        action: "<img src=x>",
        before: { departmentId: department, employmentStatus: sentinel },
        after: { departmentId: "64b7f0c2a1b2c3d4e5f60777" },
      }),
    ]);
    expect(html).toContain(
      "<bdi>Finance &lt;b&gt;&amp;&lt;/b&gt; Payroll</bdi> → <bdi>Unknown department</bdi>",
    );
    expect(html).toContain("Employment status: Unknown → removed");
    expect(html).toContain(">Change<");
    expect(html).not.toContain("<img");
    expect(html).not.toContain(sentinel);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
