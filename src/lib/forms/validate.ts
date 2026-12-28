import type { AnswerValue, Answers, ChoiceField, DayRange, Field } from "./fields";

/*
 * The server's check of a form's answers: the only way answers reach a draft or a request. Every
 * value is checked against the field the form version names; anything else is refused. Problems
 * name a field and a code, never the value given, so no answer can reach a log through them.
 */

export type ProblemCode =
  | "not_an_object"
  | "unknown_field"
  | "required"
  | "wrong_type"
  | "too_long"
  | "control_characters"
  | "markup"
  | "not_a_day"
  | "too_early"
  | "too_late"
  | "range_order"
  | "range_too_long"
  | "out_of_bounds"
  | "not_an_option"
  | "must_confirm";

/** The key of a problem that concerns the answers as a whole, not one field. */
export const wholeForm = "";

export type Validation =
  { ok: true; values: Answers } | { ok: false; problems: Record<string, ProblemCode> };

const dayPattern = /^(\d{4})-(\d{2})-(\d{2})$/;
const msPerDay = 86_400_000;
// Control characters, except the newline long text keeps (carriage returns are folded into it).
const controlInText = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const controlInLongText = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/;
// What a browser would read as the start of markup: "<" before a letter, "/", "!" or "?".
const markup = /<[a-zA-Z/!?]/;
const integerText = /^-?(0|[1-9]\d{0,14})$/;

/** The UTC day of a moment, as `YYYY-MM-DD`. */
export function utcDayOf(moment: Date): string {
  return moment.toISOString().slice(0, 10);
}

/** The days since 1970-01-01 of a real calendar day written `YYYY-MM-DD`, else null. */
export function dayNumber(day: unknown): number | null {
  if (typeof day !== "string") return null;
  const parts = dayPattern.exec(day);
  if (!parts) return null;
  const [year, month, date] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  const ms = Date.UTC(year, month - 1, date);
  const back = new Date(ms);
  if (
    year < 1900 ||
    back.getUTCFullYear() !== year ||
    back.getUTCMonth() !== month - 1 ||
    back.getUTCDate() !== date
  ) {
    return null;
  }
  return ms / msPerDay;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

type Checked = { value: AnswerValue } | { empty: true } | { problem: ProblemCode };

function checkText(raw: unknown, max: number, long: boolean): Checked {
  if (typeof raw !== "string") return { problem: "wrong_type" };
  // A string this long is refused before any work on it.
  if (raw.length > max * 4) return { problem: "too_long" };
  const text = (long ? raw.replace(/\r\n?/g, "\n") : raw).normalize("NFC").trim();
  if (text === "") return { empty: true };
  if ((long ? controlInLongText : controlInText).test(text)) {
    return { problem: "control_characters" };
  }
  if (markup.test(text)) return { problem: "markup" };
  if ([...text].length > max) return { problem: "too_long" };
  return { value: text };
}

function checkDay(raw: unknown, today: number, min: number, max: number): Checked | number {
  if (raw === "") return { empty: true };
  const day = dayNumber(raw);
  if (day === null) return { problem: typeof raw === "string" ? "not_a_day" : "wrong_type" };
  if (day < today + min) return { problem: "too_early" };
  if (day > today + max) return { problem: "too_late" };
  return day;
}

function checkOne(field: Field, raw: unknown, today: number): Checked {
  switch (field.type) {
    case "text":
      return checkText(raw, field.maxLength, false);
    case "longText":
      return checkText(raw, field.maxLength, true);
    case "date": {
      const day = checkDay(raw, today, field.minDaysAhead, field.maxDaysAhead);
      return typeof day === "number" ? { value: raw as string } : day;
    }
    case "dateRange": {
      if (raw === "" || raw === null) return { empty: true };
      if (!isPlainObject(raw)) return { problem: "wrong_type" };
      const keys = Object.keys(raw);
      if (keys.length !== 2 || !keys.includes("start") || !keys.includes("end")) {
        return { problem: "wrong_type" };
      }
      const start = checkDay(raw.start, today, field.minDaysAhead, field.maxDaysAhead);
      if (typeof start !== "number") return "empty" in start ? { problem: "required" } : start;
      const end = checkDay(raw.end, today, field.minDaysAhead, field.maxDaysAhead);
      if (typeof end !== "number") return "empty" in end ? { problem: "required" } : end;
      if (end < start) return { problem: "range_order" };
      if (end - start + 1 > field.maxSpanDays) return { problem: "range_too_long" };
      const range: DayRange = { start: raw.start as string, end: raw.end as string };
      return { value: range };
    }
    case "integer": {
      if (raw === "") return { empty: true };
      const number =
        typeof raw === "number"
          ? raw
          : typeof raw === "string" && integerText.test(raw)
            ? Number(raw)
            : NaN;
      if (typeof raw !== "number" && typeof raw !== "string") return { problem: "wrong_type" };
      if (!Number.isSafeInteger(number)) return { problem: "wrong_type" };
      if (number < field.min || number > field.max) return { problem: "out_of_bounds" };
      return { value: number };
    }
    case "choice": {
      if (raw === "") return { empty: true };
      if (typeof raw !== "string") return { problem: "wrong_type" };
      return field.options.some((option) => option.value === raw)
        ? { value: raw }
        : { problem: "not_an_option" };
    }
    case "checkbox": {
      if (typeof raw !== "boolean") return { problem: "wrong_type" };
      if (!raw) return field.required ? { problem: "must_confirm" } : { empty: true };
      return { value: true };
    }
  }
}

/**
 * Checks `input` against a form version's fields on the UTC day `today` (`YYYY-MM-DD`), returning
 * the normalised answers, or every problem by field key.
 */
export function validateAnswers(
  fields: readonly Field[],
  input: unknown,
  today: string,
): Validation {
  const todayNumber = dayNumber(today);
  if (todayNumber === null) throw new Error("today must be a UTC day written YYYY-MM-DD.");
  if (!isPlainObject(input)) return { ok: false, problems: { [wholeForm]: "not_an_object" } };

  const byKey = new Map(fields.map((field) => [field.key, field]));
  const problems: Record<string, ProblemCode> = {};
  for (const key of Object.keys(input)) {
    if (!byKey.has(key)) problems[wholeForm] = "unknown_field";
  }

  const values: Answers = {};
  for (const field of fields) {
    const present = Object.prototype.hasOwnProperty.call(input, field.key);
    const checked: Checked = present
      ? checkOne(field, input[field.key], todayNumber)
      : { empty: true };
    if ("problem" in checked) {
      problems[field.key] = checked.problem;
    } else if ("empty" in checked) {
      if (field.required)
        problems[field.key] = field.type === "checkbox" ? "must_confirm" : "required";
    } else {
      values[field.key] = checked.value;
    }
  }
  return Object.keys(problems).length === 0 ? { ok: true, values } : { ok: false, problems };
}

const dayText = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

const showDay = (day: string) => dayText.format(new Date(`${day}T00:00:00Z`));

/**
 * The plain text a page shows for a checked answer. Pages render it as text, never as markup, so
 * even an answer stored before a rule changed can't become a tag.
 */
export function answerText(field: Field, value: AnswerValue | undefined): string {
  if (value === undefined) return "Not given";
  switch (field.type) {
    case "date":
      return typeof value === "string" ? showDay(value) : "";
    case "dateRange":
      return typeof value === "object" ? `${showDay(value.start)} to ${showDay(value.end)}` : "";
    case "choice":
      return (field as ChoiceField).options.find((option) => option.value === value)?.label ?? "";
    case "checkbox":
      return value === true ? "Yes" : "No";
    default:
      return String(value);
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
