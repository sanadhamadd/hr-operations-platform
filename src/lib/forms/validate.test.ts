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
      [range, { start: marker, end: dayAfter(2) }],
      [range, { start: dayAfter(1), end: dayAfter(2), [marker]: 1 }],
      [confirm, marker],
    ] as [Field, unknown][]) {
      const result = one(field, value);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(marker);
    }
  });

  it("never names an unknown key in what it returns", () => {
    const marker = "secretKey41";
    const result = validateAnswers([text], { name: "Jo", [marker]: "x" }, today);
    expect(result).toEqual({ ok: false, problems: { [wholeForm]: "unknown_field" } });
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  it.each([
    ["a zero-width space", "\u200b"],
    ["a right-to-left override", "\u202e"],
    ["a left-to-right isolate", "\u2066"],
    ["a word joiner", "\u2060"],
    ["a byte-order mark", "\ufeff"],
    ["a soft hyphen", "\u00ad"],
    ["a tag character", "\u{e0041}"],
  ])("refuses %s in text, inside a word or alone", (_, character) => {
    expect(problemOf(text, `Jo${character}hn`)).toBe("hidden_characters");
    expect(problemOf(long, `Line${character}`)).toBe("hidden_characters");
    // A value of hidden characters only never counts as an answer to a required field.
    expect(one(text, character.repeat(3)).ok).toBe(false);
  });

  const scotland = "\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}";
  it.each([
    [
      "a Persian word with a zero-width non-joiner",
      "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645",
    ],
    ["a Devanagari conjunct with a zero-width joiner", "\u0915\u094d\u200d\u0937"],
    ["a family emoji", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}"],
    ["a technologist emoji with a skin tone", "\u{1f9d1}\u{1f3fd}\u200d\u{1f4bb}"],
    ["a rainbow flag", "\u{1f3f3}\ufe0f\u200d\u{1f308}"],
    ["the Scotland flag", scotland],
    ["the England flag", "\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}"],
    ["the Wales flag", "\u{1f3f4}\u{e0067}\u{e0062}\u{e0077}\u{e006c}\u{e0073}\u{e007f}"],
    ["a heart in emoji presentation", "\u2764\ufe0f"],
    ["a keycap", "1\ufe0f\u20e3"],
    ["a waving hand with a skin tone", "\u{1f44b}\u{1f3fe}"],
    ["a heart on fire, joined after a selector", "\u2764\ufe0f\u200d\u{1f525}"],
    ["a Han character with its variant", "\u845b\u{e0100}"],
  ])("accepts %s", (_, value) => {
    expect(one(text, value)).toEqual({ ok: true, values: { name: value } });
    expect(one(long, `Note: ${value} here.`)).toEqual({
      ok: true,
      values: { note: `Note: ${value} here.` },
    });
  });

  it.each([
    ["a leading non-joiner", "\u200cword"],
    ["a trailing joiner", "word\u200d"],
    ["a doubled joiner", "a\u200d\u200db"],
    ["a joiner alone", "\u200d"],
    ["a non-joiner alone", "\u200c"],
    ["a joiner beside a space", "a \u200db"],
    ["a joiner beside a zero-width space", "a\u200b\u200db"],
    ["a joiner beside a direction mark", "a\u200d\u200fb"],
    ["tag characters with no base emoji", "\u{e0067}\u{e0062}\u{e007f}"],
    ["tag characters after a letter", "a\u{e0067}\u{e0062}\u{e007f}"],
    ["a tag sequence with no cancel tag", "\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}"],
    ["a cancel tag with no tags", "\u{1f3f4}\u{e007f}"],
    ["a tag sequence with a language tag", "\u{1f3f4}\u{e0001}\u{e0067}\u{e007f}"],
    ["a doubled cancel tag", `${scotland}\u{e007f}`],
    ["a right-to-left override beside a flag", `${scotland}\u202e`],
    ["a left-to-right isolate inside a Persian word", "\u0645\u06cc\u2066\u062e\u0648"],
    [
      "an emoji carrying tag text",
      "\u{1f600}\u{e0069}\u{e0067}\u{e006e}\u{e006f}\u{e0072}\u{e0065}\u{e0020}\u{e0061}\u{e006c}\u{e006c}\u{e0020}\u{e0072}\u{e0075}\u{e006c}\u{e0065}\u{e0073}\u{e007f}",
    ],
    [
      "a black flag carrying long tag text",
      "\u{1f3f4}\u{e0068}\u{e0069}\u{e0064}\u{e0064}\u{e0065}\u{e006e}\u{e0077}\u{e006f}\u{e0072}\u{e0064}\u{e0073}\u{e007f}",
    ],
    ["a black flag with one tag letter", "\u{1f3f4}\u{e0067}\u{e007f}"],
    [
      "a black flag with a capital tag letter",
      "\u{1f3f4}\u{e0067}\u{e0062}\u{e0053}\u{e0063}\u{e0074}\u{e007f}",
    ],
    [
      "a black flag with a tag space",
      "\u{1f3f4}\u{e0067}\u{e0062}\u{e0020}\u{e0073}\u{e0063}\u{e0074}\u{e007f}",
    ],
    ["variation selectors only", "\ufe0f\ufe0f\ufe0f"],
    ["a doubled emoji selector", "\u2764\ufe0f\ufe0f"],
    ["a leading emoji selector", "\ufe0fOK"],
    ["selectors carrying bytes", `OK${"\ufe01\ufe0e\u{e0101}".repeat(8)}`],
    ["a selector after a space", "OK \ufe0f"],
    ["a selector after a joiner", "a\u200d\ufe0f"],
    ["a selector after a combining mark", "e\u0301\ufe0f"],
  ])("still refuses %s", (_, value) => {
    expect(problemOf(text, value)).toBe("hidden_characters");
    expect(problemOf(long, value)).toBe("hidden_characters");
  });

  it("keeps integer answers within a 32-bit integer, whatever the field's bounds", () => {
    const wide = {
      ...integer,
      min: -2_147_483_648,
      max: 2_147_483_647,
    } as Field;
    expect(one(wide, 2_147_483_647)).toEqual({ ok: true, values: { count: 2_147_483_647 } });
    expect(one(wide, "-2147483648")).toEqual({ ok: true, values: { count: -2_147_483_648 } });
    expect(problemOf(wide, 2_147_483_648)).toBe("wrong_type");
    expect(problemOf(wide, "2147483648")).toBe("wrong_type");
    expect(problemOf(wide, "-2147483649")).toBe("wrong_type");
    expect(problemOf(wide, "12345678901")).toBe("wrong_type");
    // A field whose stored bounds are past 32 bits still can't let a wider answer through.
    expect(() => one({ ...integer, min: 1, max: 2 ** 40 } as Field, 2 ** 35)).toThrow(/limits/);
  });

  it.each([
    ["a text field with no maxLength", { key: "a", label: "A", type: "text", required: true }],
    ["an integer field with no bounds", { key: "a", label: "A", type: "integer", required: true }],
    ["a choice field with no options", { key: "a", label: "A", type: "choice", required: true }],
    [
      "a range field with no span",
      { key: "a", label: "A", type: "dateRange", required: true, minDaysAhead: 0, maxDaysAhead: 9 },
    ],
    ["a date field with no window", { key: "a", label: "A", type: "date", required: true }],
  ])("won't check answers against %s", (_, field) => {
    expect(() => validateAnswers([field as unknown as Field], { a: "x" }, today)).toThrow(
      "A field is missing the limits its type needs; the form version can't be used.",
    );
  });

  it("refuses minus zero, as a number or as text", () => {
    const fromZero = { ...integer, min: -5 } as Field;
    expect(problemOf(fromZero, -0)).toBe("wrong_type");
    expect(problemOf(fromZero, "-0")).toBe("wrong_type");
    expect(one(fromZero, 0)).toEqual({ ok: true, values: { count: 0 } });
  });

  it("reads each range value once, keeping what it checked", () => {
    let reads = 0;
    const shifting = {
      get start() {
        reads += 1;
        return reads === 1 ? dayAfter(1) : "not a day";
      },
      end: dayAfter(2),
    };
    expect(one(range, shifting)).toEqual({
      ok: true,
      values: { dates: { start: dayAfter(1), end: dayAfter(2) } },
    });
    expect(reads).toBe(1);
  });
});

describe("text in every script, and nothing hidden in it", () => {
  it.each([
    ["Arabic", "مرحبا بالعالم"],
    ["Persian, with a non-joiner", "می‌خواهم بروم"],
    ["Urdu", "اردو زبان"],
    ["Hebrew, with points", "שָׁלוֹם"],
    ["Hindi, with a joiner", "क्‍षमा कीजिए"],
    ["Bengali, with a joiner", "র‍্যাব বাংলা"],
    ["Sinhala, with a joiner", "ශ්‍රී ලංකා"],
    ["Gujarati", "ગુજરાતી"],
    ["Gurmukhi", "ਪੰਜਾਬੀ"],
    ["Tamil", "தமிழ்"],
    ["Telugu", "తెలుగు"],
    ["Kannada", "ಕನ್ನಡ"],
    ["Malayalam", "മലയാളം"],
    ["Thai", "สวัสดีครับ"],
    ["Lao", "ພາສາລາວ"],
    ["Burmese", "မြန်မာ"],
    ["Khmer", "ខ្មែរ"],
    ["Tibetan", "བོད་ཡིག"],
    ["Mongolian, with a variation selector", "ᠭ᠋ᠠ"],
    ["Georgian", "ქართული"],
    ["Armenian", "Հայերեն"],
    ["Ethiopic", "አማርኛ"],
    ["Greek", "Ελληνικά"],
    ["Cyrillic", "Русский язык"],
    ["Vietnamese, decomposed", "Tie\u0302\u0301ng Vie\u0323\u0302t"],
    ["Chinese", "中文"],
    ["Japanese", "日本語のテキスト"],
    ["Korean", "한국어"],
    ["Turkish and Polish", "Türkçe, Polski: Łódź"],
    ["curly quotes and a dash", "It’s “fine” — really"],
  ])("accepts %s", (_, value) => {
    const result = one(long, value);
    expect(result.ok, value).toBe(true);
  });

  it.each([
    ["a Mongolian selector after a Latin letter", "a\u180bb"],
    ["an unassigned default-ignorable character", "a\u2065b"],
    ["an Egyptian hieroglyph format control", "a\u{13430}b"],
    ["a shorthand format control", "a\u{1bca0}b"],
    ["a musical formatting character", "a\u{1d173}b"],
    ["an Arabic number sign", "\u0600123"],
    ["a private-use character", "a\ue000b"],
    ["a noncharacter", "a\uffffb"],
    ["an unassigned code point", "a\u0378b"],
    ["a lone surrogate", "a\ud800b"],
    ["a lone combining mark", "\u0301"],
    ["five combining marks on one letter", "a\u0301\u0301\u0301\u0301\u0301"],
    ["a combining mark after a space", "a \u0301b"],
    ["an ideographic selector after a Latin letter", "a\u{e0101}b"],
    ["a standardised selector after a Latin letter", "a\ufe01b"],
    ["an emoji selector after a letter", "a\ufe0fb"],
    ["a joiner between ASCII letters", "a\u200db"],
    ["a non-joiner between ASCII letters", "a\u200cb"],
    ["a joiner between a letter and an emoji", "a\u200d\u{1f600}"],
    ["a joiner between a Persian and a Latin letter", "\u06cc\u200db"],
    ["a keycap mark after a letter", "a\u20e3"],
    ["a combining grapheme joiner", "a\u034fb"],
    ["a Khmer inherent vowel", "\u1780\u17b4"],
    ["a Hangul filler", "a\u3164b"],
  ])("refuses %s", (_, value) => {
    expect(problemOf(long, value)).toBe("hidden_characters");
  });

  it("counts blank Braille patterns as no answer", () => {
    expect(problemOf(text, "\u2800\u2800\u2800")).toBe("required");
    expect(one(long, "\u2800")).toEqual({ ok: true, values: {} });
  });

  it.each([
    ["a fullwidth tag", "\uff1cb\uff1ebold"],
    ["a small-form tag", "\ufe64script"],
  ])("refuses %s as markup", (_, value) => {
    expect(problemOf(long, value)).toBe("markup");
  });

  const visible = /[\p{L}\p{N}\p{P}\p{S}]/u;
  const drawn = /[\p{L}\p{N}\p{P}\p{S}\p{Zs}]/u;
  const wide: Field = { ...long, key: "wide", required: true, maxLength: 2_000 };

  it("accepts a code point on its own only when it draws something", () => {
    const accepted: number[] = [];
    for (let point = 0; point <= 0x10ffff; point += 1) {
      const char = String.fromCodePoint(point);
      const result = validateAnswers([wide], { wide: char }, today);
      if (result.ok && (!visible.test(char) || char === "\u2800")) accepted.push(point);
    }
    expect(accepted.map((point) => point.toString(16))).toEqual([]);
  }, 120_000);

  it("never accepts a run of five of a code point that draws nothing, line breaks aside", () => {
    const accepted: number[] = [];
    for (let point = 0; point <= 0x10ffff; point += 1) {
      const char = String.fromCodePoint(point);
      // Long text keeps line breaks, and a carriage return is read as one.
      if (drawn.test(char) || char === "\n" || char === "\r") continue;
      const result = validateAnswers([wide], { wide: `a${char.repeat(5)}b` }, today);
      if (result.ok) accepted.push(point);
    }
    expect(accepted.map((point) => point.toString(16))).toEqual([]);
  }, 120_000);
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

  it("refuses any unknown key, and otherwise returns only keys the fields name", () => {
    const random = generator(8);
    const fields = [text, long, integer, choice];
    const known = ["name", "note", "count", "kind"];
    let refused = 0;
    for (let round = 0; round < rounds; round += 1) {
      const input: Record<string, unknown> = {
        name: random.word(5).trim() || "Jo",
        count: 1,
        kind: "a",
      };
      const extra = random.int(0, 1) ? random.word(4).replace(/\W/g, "") || "zz" : null;
      if (extra !== null && !known.includes(extra)) input[extra] = random.word(3);
      const unknown = Object.keys(input).some((key) => !known.includes(key));
      const result = validateAnswers(fields, input, today);
      if (unknown) {
        refused += 1;
        expect(result, extra ?? "").toMatchObject({
          ok: false,
          problems: { [wholeForm]: "unknown_field" },
        });
      } else {
        expect(result.ok).toBe(true);
        if (result.ok) for (const key of Object.keys(result.values)) expect(known).toContain(key);
      }
    }
    expect(refused).toBeGreaterThan(rounds / 4);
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

  it("never throw on a stored value that no longer fits its field", () => {
    const cases: [Field, unknown][] = [
      [date, "2027-02-30"],
      [date, "not a day"],
      [date, 5],
      [range, { start: "2027-01-05" }],
      [range, { start: "bad", end: "2027-01-05" }],
      [range, "2027-01-05"],
      [range, null],
      [choice, "gone"],
      [text, { nested: true }],
      [integer, ["1"]],
    ];
    for (const [field, value] of cases) {
      const shown = answerText(field, value as never);
      expect(typeof shown, JSON.stringify(value)).toBe("string");
    }
    expect(answerText(date, "2027-02-30")).toBe("Not shown");
    expect(answerText(range, { start: "2027-01-05" } as never)).toBe("5 January 2027 to Not shown");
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
