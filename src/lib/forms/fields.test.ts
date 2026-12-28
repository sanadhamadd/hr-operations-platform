import { describe, expect, it } from "vitest";

import { checkDefinition, fieldCaps, type Field, type FormDefinition } from "./fields";
import { addressChange, equipmentRequest, leaveRequest, sampleForms } from "./samples";

const base: FormDefinition = {
  slug: "sample",
  title: "Sample",
  description: "A sample form.",
  audiences: ["all"],
  chain: ["hr"],
  fields: [{ key: "name", label: "Name", type: "text", required: true, maxLength: 50 }],
};

const withField = (field: Record<string, unknown>): FormDefinition => ({
  ...base,
  fields: [field as Field],
});

describe("the sample forms", () => {
  it("each pass the definition check", () => {
    for (const form of sampleForms) expect(checkDefinition(form), form.slug).toEqual([]);
  });

  it("send leave and equipment to the manager first, and an address change to HR only", () => {
    expect(leaveRequest.chain).toEqual(["manager", "hr"]);
    expect(equipmentRequest.chain).toEqual(["manager", "hr"]);
    expect(addressChange.chain).toEqual(["hr"]);
  });

  it("say on every long-text field that sensitive detail isn't asked for", () => {
    const longText = sampleForms
      .flatMap((form) => form.fields)
      .filter((f) => f.type === "longText");
    expect(longText.length).toBeGreaterThan(0);
    for (const field of longText) expect(field.help).toMatch(/medical or other sensitive details/);
  });

  it("accept every FAQ audience kind and a department id", () => {
    expect(
      checkDefinition({
        ...base,
        audiences: ["all", "managers", "hr", "65a1b2c3d4e5f60718293a4b"],
      }),
    ).toEqual([]);
    expect(checkDefinition({ ...base, audiences: ["hr"] })).toEqual([]);
  });

  it("accept a joined word and a flag in a definition's text", () => {
    expect(
      checkDefinition({
        ...base,
        title: "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645",
        description:
          "Leave from \u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f} offices.",
      }),
    ).toEqual([]);
  });

  it("ask for a made-up address on the address form", () => {
    expect(addressChange.description).toMatch(/made-up address/);
    expect(addressChange.fields.find((field) => field.key === "line1")?.help).toMatch(
      /made-up address/,
    );
  });

  it("accept integer bounds at the edges of a 32-bit integer", () => {
    const field = {
      key: "n",
      label: "N",
      type: "integer",
      required: true,
      min: -2_147_483_648,
      max: 2_147_483_647,
    };
    expect(checkDefinition(withField(field))).toEqual([]);
  });

  it("have distinct slugs", () => {
    expect(new Set(sampleForms.map((form) => form.slug)).size).toBe(sampleForms.length);
  });
});

describe("the definition check refuses", () => {
  it.each([
    ["a slug with capitals", { ...base, slug: "Leave" }, "slug"],
    ["a one-character slug", { ...base, slug: "a" }, "slug"],
    ["a slug with a trailing dash", { ...base, slug: "leave-" }, "slug"],
    ["no audiences", { ...base, audiences: [] }, "audiences"],
    ["a repeated audience", { ...base, audiences: ["all", "all"] }, "audiences"],
    ["a chain HR then manager", { ...base, chain: ["hr", "manager"] }, "chain"],
    ["a manager-only chain", { ...base, chain: ["manager"] }, "chain"],
    ["no fields", { ...base, fields: [] }, "fields count"],
    [
      "more fields than the cap",
      {
        ...base,
        fields: Array.from({ length: fieldCaps.fields + 1 }, (_, index) => ({
          key: `f${index}`,
          label: "F",
          type: "checkbox",
          required: false,
        })),
      },
      "fields count",
    ],
    ["an empty title", { ...base, title: " " }, "title"],
    ["an audience in capitals", { ...base, audiences: ["Managers"] }, "audiences"],
    ["an audience of HR in capitals", { ...base, audiences: ["HR"] }, "audiences"],
    ["an unknown audience kind", { ...base, audiences: ["everyone"] }, "audiences"],
    ["a repeated audience", { ...base, audiences: ["hr", "hr"] }, "audiences"],
    ["a padded department id", { ...base, audiences: [" 65a1b2c3d4e5f60718293a4b"] }, "audiences"],
    ["a title with markup", { ...base, title: "Leave <b>now</b>" }, "title"],
    [
      "a description with a hidden character",
      { ...base, description: "Ask\u202e here." },
      "description",
    ],
    ["a title with a newline", { ...base, title: "Leave\nrequest" }, "title"],
    ["a title with a stray joiner", { ...base, title: "Leave\u200d" }, "title"],
  ] as [string, unknown, string][])("%s", (_, definition, problem) => {
    expect(checkDefinition(definition as FormDefinition)).toContain(problem);
  });

  it.each([
    ["a key that isn't a plain name", { key: "first name" }, "key is not a plain name"],
    ["a prototype key", { key: "__proto__" }, "key is not a plain name"],
    ["a constructor key", { key: "constructor" }, "key is not a plain name"],
    ["a toString key", { key: "toString" }, "key is not a plain name"],
    ["a valueOf key", { key: "valueOf" }, "key is not a plain name"],
    ["a label with markup", { label: "<i>Name</i>" }, "label"],
    ["help with a zero-width space", { help: "Your\u200b name" }, "help"],
    ["text longer than its cap", { maxLength: fieldCaps.text + 1 }, "maxLength out of range"],
    [
      "long text without help",
      { type: "longText", maxLength: 100, help: undefined },
      "long text needs help text",
    ],
    [
      "long text past its cap",
      { type: "longText", maxLength: fieldCaps.longText + 1, help: "No details." },
      "maxLength out of range",
    ],
    [
      "a date window past two years",
      { type: "date", minDaysAhead: 0, maxDaysAhead: fieldCaps.daysAhead + 1 },
      "day window out of range",
    ],
    [
      "a date window the wrong way round",
      { type: "date", minDaysAhead: 5, maxDaysAhead: 1 },
      "day window out of range",
    ],
    [
      "a range with no span",
      { type: "dateRange", minDaysAhead: 0, maxDaysAhead: 30, maxSpanDays: 0 },
      "maxSpanDays out of range",
    ],
    ["integer bounds the wrong way round", { type: "integer", min: 5, max: 1 }, "integer bounds"],
    ["fractional integer bounds", { type: "integer", min: 0.5, max: 1 }, "integer bounds"],
    [
      "an integer bound past 32 bits",
      { type: "integer", min: 1, max: 2_147_483_648 },
      "integer bounds",
    ],
    [
      "an integer bound below 32 bits",
      { type: "integer", min: -2_147_483_649, max: 1 },
      "integer bounds",
    ],
    [
      "a choice with one option",
      { type: "choice", options: [{ value: "a", label: "A" }] },
      "options count",
    ],
    [
      "a choice with a repeated option",
      {
        type: "choice",
        options: [
          { value: "a", label: "A" },
          { value: "a", label: "Again" },
        ],
      },
      "duplicate option",
    ],
    ["an unknown type", { type: "file" }, "unknown type"],
    [
      "an option label with markup",
      {
        type: "choice",
        options: [
          { value: "a", label: "<b>A</b>" },
          { value: "b", label: "B" },
        ],
      },
      "option",
    ],
  ] as [string, Record<string, unknown>, string][])("%s", (_, change, problem) => {
    const field = {
      key: "name",
      label: "Name",
      type: "text",
      required: true,
      maxLength: 50,
      ...change,
    };
    expect(checkDefinition(withField(field)).join("\n")).toContain(problem);
  });

  it("a repeated field key", () => {
    const field = { key: "name", label: "Name", type: "text", required: true, maxLength: 50 };
    expect(checkDefinition({ ...base, fields: [field, field] as Field[] })).toContain(
      "field 2: duplicate key",
    );
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
