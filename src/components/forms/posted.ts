import type { Field } from "@/lib/forms/fields";
import type { ProblemCode } from "@/lib/forms/validate";

/*
 * How a form's fields travel in a post, and back. Only the fields the form version names are read
 * from a post, by their keys, so nothing else a browser sends ever reaches the validator. Each is
 * posted as `answer.<key>`, so no field can collide with the form's own controls (slug, version,
 * intent). A date range posts its two days as `answer.<key>.start` and `answer.<key>.end`; a box
 * posts "on" when ticked.
 */

/** The name a field's answer is posted under. */
export const answerName = (key: string) => `answer.${key}`;

export type Posted = {
  /** The answers as the validator takes them: empty text and ranges left out, a box false. */
  values: Record<string, unknown>;
  /** Date ranges with one day filled in and the other empty: a draft can't keep half a range. */
  halfRanges: string[];
};

const text = (value: FormDataEntryValue | null) => (typeof value === "string" ? value : "");

/** The answers a post gives for these fields. */
export function postedAnswers(fields: readonly Field[], form: FormData): Posted {
  const values: Record<string, unknown> = {};
  const halfRanges: string[] = [];
  for (const field of fields) {
    switch (field.type) {
      case "dateRange": {
        const start = text(form.get(`${answerName(field.key)}.start`));
        const end = text(form.get(`${answerName(field.key)}.end`));
        if (start === "" && end === "") break;
        if (start === "" || end === "") halfRanges.push(field.key);
        values[field.key] = { start, end };
        break;
      }
      case "checkbox":
        values[field.key] = form.get(answerName(field.key)) === "on";
        break;
      default: {
        const value = text(form.get(answerName(field.key)));
        if (value !== "") values[field.key] = value;
      }
    }
  }
  return { values, halfRanges };
}

/** What each problem says, beside its field. No value given is ever repeated. */
export const problemWords: Record<ProblemCode, string> = {
  not_an_object: "These answers couldn't be read. Reload the page and try again.",
  unknown_field: "These answers don't match this form. Reload the page and try again.",
  required: "Fill this in.",
  wrong_type: "This answer isn't the right kind.",
  too_long: "This answer is too long.",
  control_characters: "This answer has characters that can't be kept, such as tabs.",
  hidden_characters: "This answer has hidden characters. Retype it rather than pasting it.",
  markup: "Remove the angle brackets: this field takes plain text.",
  not_a_day: "Enter a day, such as 2027-01-31.",
  too_early: "This day is too soon.",
  too_late: "This day is too far ahead.",
  range_order: "The last day is before the first day.",
  range_too_long: "This range is longer than the form allows.",
  out_of_bounds: "This number is outside the range the form allows.",
  not_an_option: "Choose one of the options.",
  must_confirm: "Tick this box to submit.",
};

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
