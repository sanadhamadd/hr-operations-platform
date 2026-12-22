import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { Field } from "./fields";
import { addressChange, equipmentRequest, leaveRequest } from "./samples";
import { answerText, dayNumber, utcDayOf, validateAnswers, wholeForm } from "./validate";

const today = "2026-12-22";
const dayAfter = (days: number) =>
  utcDayOf(new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000));

const text: Field = { key: "name", label: "Name", type: "text", required: true, maxLength: 20 };
const long: Field = {
  key: "note",
  label: "Note",
  help: "No details.",
  type: "longText",
  required: false,
  maxLength: 100,
};
const date: Field = {
  key: "on",
  label: "On",
  type: "date",
  required: true,
  minDaysAhead: 1,
  maxDaysAhead: 30,
};
const range: Field = {
  key: "dates",
  label: "Dates",
  type: "dateRange",
  required: true,
  minDaysAhead: 0,
  maxDaysAhead: 60,
  maxSpanDays: 10,
};
const integer: Field = {
  key: "count",
  label: "Count",
  type: "integer",
  required: true,
  min: 1,
  max: 5,
};
const choice: Field = {
  key: "kind",
  label: "Kind",
  type: "choice",
  required: true,
  options: [
    { value: "a", label: "Option A" },
    { value: "b", label: "Option B" },
  ],
};
const confirm: Field = { key: "ok", label: "Confirm", type: "checkbox", required: true };

const one = (field: Field, value: unknown) =>
  validateAnswers([field], { [field.key]: value }, today);
const problemOf = (field: Field, value: unknown) => {
  const result = one(field, value);
  return result.ok ? null : (result.problems[field.key] ?? result.problems[wholeForm]);
};

/** A small seeded generator, so a failing property case can be replayed. */
function generator(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const pick = <T>(items: readonly T[]) => items[int(0, items.length - 1)];
  const word = (length: number) =>
    Array.from({ length }, () => pick([..."abcdefghijklmnopqrstuvwxyz ÉéßçøÅ0123456789,.-'"])).join(
      "",
    );
  return { int, pick, word };
}

const rounds = 500;

describe("each field type", () => {
  it("trims and normalises text, and leaves an empty optional answer out", () => {
    expect(one(text, "  Jo Bloggs  ")).toEqual({ ok: true, values: { name: "Jo Bloggs" } });
    expect(one(text, "Cafe\u0301")).toEqual({ ok: true, values: { name: "Café" } });
    expect(validateAnswers([long], { note: "   " }, today)).toEqual({ ok: true, values: {} });
    expect(validateAnswers([long], {}, today)).toEqual({ ok: true, values: {} });
  });

  it("keeps newlines in long text only, folding carriage returns", () => {
    expect(validateAnswers([long], { note: "one\r\ntwo" }, today)).toEqual({
      ok: true,
      values: { note: "one\ntwo" },
    });
    expect(problemOf(text, "one\ntwo")).toBe("control_characters");
    expect(problemOf(long, "one\u0000two")).toBe("control_characters");
  });

  it("counts characters, not code units", () => {
    expect(one(text, "😀".repeat(20)).ok).toBe(true);
    expect(problemOf(text, "😀".repeat(21))).toBe("too_long");
  });

  it("allows a less-than sign that starts no tag", () => {
    expect(one(text, "a < b & c > d").ok).toBe(true);
  });

  it("checks a date against its window around today", () => {
    expect(one(date, dayAfter(1))).toEqual({ ok: true, values: { on: dayAfter(1) } });
    expect(problemOf(date, today)).toBe("too_early");
    expect(problemOf(date, dayAfter(31))).toBe("too_late");
    expect(problemOf(date, "2027-02-30")).toBe("not_a_day");
    expect(problemOf(date, "2027-1-5")).toBe("not_a_day");
    expect(problemOf(date, "2027-01-05T00:00:00Z")).toBe("not_a_day");
    expect(problemOf(date, 1_800_000_000_000)).toBe("wrong_type");
  });

  it("checks a range's order and span, counting both days", () => {
    const answer = { start: dayAfter(2), end: dayAfter(11) };
    expect(one(range, answer)).toEqual({ ok: true, values: { dates: answer } });
    expect(problemOf(range, { start: dayAfter(2), end: dayAfter(12) })).toBe("range_too_long");
    expect(problemOf(range, { start: dayAfter(5), end: dayAfter(4) })).toBe("range_order");
    expect(problemOf(range, { start: dayAfter(5) })).toBe("wrong_type");
    expect(problemOf(range, { start: dayAfter(5), end: "" })).toBe("required");
  });

  it("takes an integer as a number or its plain decimal text", () => {
    expect(one(integer, 3)).toEqual({ ok: true, values: { count: 3 } });
    expect(one(integer, "4")).toEqual({ ok: true, values: { count: 4 } });
    for (const bad of ["04", "4.0", "1e0", " 4", "0x4", 2.5, true]) {
      expect(problemOf(integer, bad), String(bad)).toBe("wrong_type");
    }
    expect(problemOf(integer, 6)).toBe("out_of_bounds");
  });

  it("takes only a listed option", () => {
    expect(one(choice, "b")).toEqual({ ok: true, values: { kind: "b" } });
    expect(problemOf(choice, "Option B")).toBe("not_an_option");
    expect(problemOf(choice, "")).toBe("required");
  });

  it("needs a required checkbox ticked, as a boolean", () => {
    expect(one(confirm, true)).toEqual({ ok: true, values: { ok: true } });
    expect(problemOf(confirm, false)).toBe("must_confirm");
    expect(problemOf(confirm, "on")).toBe("wrong_type");
  });

  it("reports every problem at once, by field", () => {
    expect(validateAnswers([text, integer, choice], { count: 9 }, today)).toEqual({
      ok: false,
      problems: { name: "required", count: "out_of_bounds", kind: "required" },
    });
  });
});

describe("hostile answers", () => {
  const fields = [text, long, date, range, integer, choice, confirm];
  const valid = {
    name: "Jo",
    on: dayAfter(3),
    dates: { start: dayAfter(1), end: dayAfter(2) },
    count: 2,
    kind: "a",
    ok: true,
  };

  it("accepts the valid baseline the other cases change", () => {
    expect(validateAnswers(fields, valid, today).ok).toBe(true);
  });

  it.each([
    ["an unknown key", { ...valid, extra: "x" }],
    ["a prototype key", JSON.parse(`{"__proto__": {"name": "x"}, "name": "Jo"}`)],
    ["a constructor key", { ...valid, constructor: "x" }],
  ])("refuses %s as a whole", (_, input) => {
    expect(validateAnswers(fields, input, today)).toMatchObject({
      ok: false,
      problems: { [wholeForm]: "unknown_field" },
    });
  });

  it.each([
    ["an array", []],
    ["null", null],
    ["a string", "name=Jo"],
    ["a class instance", new Date()],
  ])("refuses %s in place of the answers", (_, input) => {
    expect(validateAnswers(fields, input, today)).toEqual({
      ok: false,
      problems: { [wholeForm]: "not_an_object" },
    });
  });

  it.each([
    ["extra nesting in text", text, { value: "Jo" }, "wrong_type"],
    ["an array in text", text, ["Jo"], "wrong_type"],
    [
      "an extra key in a range",
      range,
      { start: dayAfter(1), end: dayAfter(2), more: 1 },
      "wrong_type",
    ],
    ["a nested range", range, { start: { start: dayAfter(1) }, end: dayAfter(2) }, "wrong_type"],
    ["NaN", integer, Number.NaN, "wrong_type"],
    ["Infinity", integer, Number.POSITIVE_INFINITY, "wrong_type"],
    ["a huge integer", integer, 2 ** 60, "wrong_type"],
    ["a date before 1900", date, "1899-12-31", "not_a_day"],
    ["a date far out of range", date, "9999-12-31", "too_late"],
    ["a script tag", text, "<script>alert(1)</script>", "markup"],
    ["an image tag", long, 'hi <img src=x onerror="alert(1)">', "markup"],
    ["a closing tag", text, "</b>", "markup"],
    ["a comment", long, "<!-- x -->", "markup"],
    ["a 10 kB string", long, "x".repeat(10_240), "too_long"],
    ["a 10 kB string of spaces around a word", text, `${" ".repeat(10_240)}Jo`, "too_long"],
  ] as [string, Field, unknown, string][])("refuses %s", (_, field, value, code) => {
    expect(problemOf(field, value)).toBe(code);
  });

  it("never repeats the value given in what it returns", () => {
    const marker = "secret-value-41";
    for (const [field, value] of [
      [text, `<b>${marker}</b>`],
      [long, `${marker}`.repeat(200)],
      [choice, marker],
      [date, marker],
      [integer, marker],
    ] as [Field, unknown][]) {
      const result = one(field, value);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(marker);
    }
  });
});

describe("properties over random answers", () => {
  it("accepts and returns any text within the limit, trimmed", () => {
    const random = generator(1);
    for (let round = 0; round < rounds; round += 1) {
      const value = random.word(random.int(1, 20));
      const result = one({ ...text, required: false }, value);
      const trimmed = value.normalize("NFC").trim();
      expect(result, value).toEqual({ ok: true, values: trimmed ? { name: trimmed } : {} });
    }
  });

  it("refuses any text holding a tag, whatever surrounds it", () => {
    const random = generator(2);
    for (let round = 0; round < rounds; round += 1) {
      const tag = random.pick(["<a", "<script", "</p", "<!", "<?xml", "<IMG"]);
      const value = `${random.word(random.int(0, 30))}${tag}${random.word(random.int(0, 30))}`;
      expect(problemOf(long, value), value).toBe("markup");
    }
  });

  it("refuses any control character in text", () => {
    const random = generator(3);
    for (let round = 0; round < rounds; round += 1) {
      const control = String.fromCharCode(random.pick([0, 1, 7, 8, 11, 12, 27, 31, 127, 133, 159]));
      const value = `${random.word(random.int(1, 8))}${control}${random.word(random.int(1, 8))}`;
      expect(problemOf(text, value), JSON.stringify(value)).toBe("control_characters");
    }
  });

  it("decides any day against the window exactly", () => {
    const random = generator(4);
    for (let round = 0; round < rounds; round += 1) {
      const offset = random.int(-40, 70);
      const result = one(date, dayAfter(offset));
      expect(result.ok, String(offset)).toBe(offset >= 1 && offset <= 30);
    }
  });

  it("decides any range by order, window and span exactly", () => {
    const random = generator(5);
    for (let round = 0; round < rounds; round += 1) {
      const start = random.int(-5, 70);
      const end = random.int(-5, 70);
      const expected = start >= 0 && end <= 60 && start <= end && end - start + 1 <= 10;
      const result = one(range, { start: dayAfter(start), end: dayAfter(end) });
      expect(result.ok, `${start}..${end}`).toBe(expected);
    }
  });

  it("decides any integer, as a number or text, by its bounds", () => {
    const random = generator(6);
    for (let round = 0; round < rounds; round += 1) {
      const value = random.int(-20, 20);
      const given = random.pick([true, false]) ? value : String(value);
      const result = one(integer, given);
      expect(result.ok, String(given)).toBe(value >= 1 && value <= 5);
      if (result.ok) expect(result.values.count).toBe(value);
    }
  });

  it("refuses any value of the wrong shape for every field", () => {
    const random = generator(7);
    const shapes = [
      () => ({ nested: random.word(3) }),
      () => [random.word(3)],
      () => Number.NaN,
      () => null,
      () => undefined,
      () => () => 1,
      () => Symbol("x"),
      () => BigInt(5),
    ];
    for (let round = 0; round < rounds; round += 1) {
      const field = random.pick([text, long, date, integer, choice, confirm, range]);
      const value = random.pick(shapes)();
      if (value === undefined || (value === null && field.type === "dateRange")) continue;
      const result = one(field, value);
      expect(result.ok, `${field.type} ${String(typeof value)}`).toBe(false);
    }
  });

  it("only ever returns keys the fields name", () => {
    const random = generator(8);
    const fields = [text, long, integer, choice];
    for (let round = 0; round < rounds; round += 1) {
      const input: Record<string, unknown> = { name: random.word(5), count: 1, kind: "a" };
      if (random.int(0, 1)) input[random.word(4).replace(/\W/g, "") || "zz"] = random.word(3);
      const result = validateAnswers(fields, input, today);
      if (result.ok) {
        for (const key of Object.keys(result.values))
          expect(["name", "note", "count", "kind"]).toContain(key);
      }
    }
  });
});

describe("the sample forms' answers", () => {
  it("accept a filled-in leave request and refuse one starting today", () => {
    const answers = { leaveType: "annual", dates: { start: dayAfter(7), end: dayAfter(11) } };
    expect(validateAnswers(leaveRequest.fields, answers, today).ok).toBe(true);
    expect(
      validateAnswers(
        leaveRequest.fields,
        { ...answers, dates: { start: today, end: dayAfter(1) } },
        today,
      ),
    ).toMatchObject({ ok: false, problems: { dates: "too_early" } });
  });

  it("accept an equipment request with the quantity as text, as a page posts it", () => {
    const answers = {
      item: "monitor",
      quantity: "2",
      reason: "A second screen for design reviews.",
    };
    expect(validateAnswers(equipmentRequest.fields, answers, today)).toMatchObject({
      ok: true,
      values: { quantity: 2 },
    });
  });

  it("need the address change confirmed", () => {
    const answers = {
      line1: "12 Example Street",
      city: "Sampletown",
      postcode: "ST1 2AB",
      country: "Exampleland",
      effectiveFrom: today,
      confirmed: false,
    };
    expect(validateAnswers(addressChange.fields, answers, today)).toEqual({
      ok: false,
      problems: { confirmed: "must_confirm" },
    });
    expect(validateAnswers(addressChange.fields, { ...answers, confirmed: true }, today).ok).toBe(
      true,
    );
  });
});

describe("answers shown on a page", () => {
  it("are plain text, escaped when rendered", () => {
    const shown = answerText(text, "a < b & c");
    expect(renderToStaticMarkup(createElement("p", null, shown))).toBe("<p>a &lt; b &amp; c</p>");
  });

  it("show days, ranges, options and checkboxes in words", () => {
    expect(answerText(date, "2027-01-05")).toBe("5 January 2027");
    expect(answerText(range, { start: "2027-01-05", end: "2027-01-07" })).toBe(
      "5 January 2027 to 7 January 2027",
    );
    expect(answerText(choice, "b")).toBe("Option B");
    expect(answerText(confirm, true)).toBe("Yes");
    expect(answerText(long, undefined)).toBe("Not given");
  });
});

describe("days", () => {
  it("are real calendar days only, leap days included", () => {
    expect(dayNumber("2028-02-29")).not.toBeNull();
    expect(dayNumber("2027-02-29")).toBeNull();
    expect(dayNumber("2027-13-01")).toBeNull();
  });

  it("refuse a today that isn't a day", () => {
    expect(() => validateAnswers([text], { name: "Jo" }, "22/12/2026")).toThrow(/UTC day/);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
