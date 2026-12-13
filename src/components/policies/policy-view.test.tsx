import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { paragraphsOf, PolicyView, PublishedList, sectionAnchor } from "./policy-view";

const policy = {
  title: "Annual leave",
  number: 3,
  publishedAt: new Date("2026-11-02T09:30:00Z"),
  sections: [
    {
      sectionId: "1a2b3c4d5e6f7a8b",
      heading: "Allowance",
      body: "25 days.\n\nPlus public holidays.",
    },
    {
      sectionId: "9f8e7d6c5b4a3921",
      heading: "Booking",
      body: "Ask your manager.\nTwo weeks ahead.",
    },
  ],
};
const visible = (html: string) => html.replaceAll("<!-- -->", "");

describe("a published policy", () => {
  it("shows its title, version number and date", () => {
    const html = visible(renderToStaticMarkup(<PolicyView policy={policy} />));
    expect(html).toContain("<h1>Annual leave</h1>");
    expect(html).toContain("Version 3, published 2026-11-02");
  });

  it("anchors each section by its id, and its contents link to exactly those anchors", () => {
    const html = renderToStaticMarkup(<PolicyView policy={policy} />);
    const anchors = [...html.matchAll(/<h2 id="([^"]+)"/g)].map((match) => match[1]);
    const links = [...html.matchAll(/<a href="#([^"]+)"/g)].map((match) => match[1]);
    expect(anchors).toEqual(policy.sections.map((section) => sectionAnchor(section.sectionId)));
    expect(links).toEqual(anchors);
    expect(sectionAnchor("1a2b3c4d5e6f7a8b")).toBe("s-1a2b3c4d5e6f7a8b");
  });

  it("splits a body into paragraphs on blank lines, keeping single line breaks", () => {
    expect(paragraphsOf("One.\r\n\r\n  Two.\n\n\n")).toEqual(["One.", "Two."]);
    const html = renderToStaticMarkup(<PolicyView policy={policy} />);
    expect(html).toContain("<p><span>25 days.</span></p><p><span>Plus public holidays.</span></p>");
    expect(html).toContain("<span>Ask your manager.</span><span><br/>Two weeks ahead.</span>");
  });

  it("shows markup in the text as text", () => {
    const html = renderToStaticMarkup(
      <PolicyView
        policy={{
          ...policy,
          title: "<b>Title</b>",
          sections: [
            { sectionId: "abc", heading: "<i>H</i>", body: '<script>alert("x")</script>' },
          ],
        }}
      />,
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("lists no contents for a single section", () => {
    const html = renderToStaticMarkup(
      <PolicyView policy={{ ...policy, sections: [policy.sections[0]!] }} />,
    );
    expect(html).not.toContain('aria-label="Sections"');
  });
});

describe("the published list", () => {
  it("links each policy by its address, with its version", () => {
    const html = visible(
      renderToStaticMarkup(
        <PublishedList policies={[{ id: "p1", slug: "annual-leave", ...policy }]} />,
      ),
    );
    expect(html).toContain('href="/policies/annual-leave"');
    expect(html).toContain("Version 3, published 2026-11-02");
  });

  it("says when nothing has been published", () => {
    expect(renderToStaticMarkup(<PublishedList policies={[]} />)).toContain(
      "No policies have been published yet.",
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
