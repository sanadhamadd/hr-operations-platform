/*
 * The field model a form is built from, and the check every form definition must pass before it is
 * published. Pure: it reads nothing and writes nothing, so the publisher, the request service and
 * the pages all share it.
 */

/** The caps no field's own limits may pass. */
export const fieldCaps = {
  fields: 20,
  keyLength: 40,
  labelLength: 120,
  helpLength: 300,
  text: 200,
  longText: 2_000,
  optionsMin: 2,
  optionsMax: 20,
  optionLength: 80,
  /** How far ahead of today any date may be, in days. */
  daysAhead: 730,
  /** How far before today a date may be, in days. */
  daysBefore: 366,
  slugMin: 2,
  slugMax: 60,
  titleLength: 120,
  descriptionLength: 600,
  audiences: 50,
  /** Integer bounds, and so integer answers, fit a 32-bit integer, as the store keeps them. */
  integerMin: -2_147_483_648,
  integerMax: 2_147_483_647,
} as const;

export const keyPattern = /^[a-z][a-zA-Z0-9]*$/;
export const slugPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** The named audiences, as FAQs have them; any other audience is a department's id. */
export const audienceKinds = ["all", "managers", "hr"] as const;
/** A department audience is the department's id. */
const departmentIdPattern = /^[0-9a-f]{24}$/;

// Control characters, except the newline long text keeps.
const controls = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/;
// Characters that show nothing or change the order text is read in: soft hyphen, zero-width
// characters, direction marks, overrides and isolates, the byte-order mark, interlinear annotation
// and the tag block. A value made only of them would look empty to a reader. The two joiners, the
// variation selectors and flag tags are not listed here: they are allowed only where they shape
// what is shown.
const hidden =
  /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb]|[\u{e0000}-\u{e007f}]/u;
// A subdivision flag, such as Scotland's: the black flag, two to seven tag letters or digits naming
// the region, then the cancel tag. No other tag sequence is shown as anything, so any other tag
// character stays hidden text.
const subdivisionFlag = /\u{1f3f4}[\u{e0030}-\u{e0039}\u{e0061}-\u{e007a}]{2,7}\u{e007f}/gu;
// A zero-width non-joiner or joiner without a visible character on both sides: leading, trailing,
// doubled, next to a space or another hidden character, or alone. Written words (Persian, the
// Indic scripts) and joined emoji always have one on each side.
const strayJoiner =
  /(?<![^\s\p{Cc}\p{Cf}\u034f\u115f\u1160\u17b4\u17b5\u3164\uffa0])[\u200c\u200d]|[\u200c\u200d](?![^\s\p{Cc}\p{Cf}\u034f\u115f\u1160\u17b4\u17b5\u3164\uffa0])/u;
// A variation selector that doesn't directly follow a visible base character: leading, doubled,
// after a space, a joiner or a combining mark, or alone. One selector after a base picks how it is
// drawn (an emoji's presentation, a Han character's variant); any more would carry hidden bytes.
const straySelector =
  /(?<![^\s\p{Cc}\p{Cf}\p{M}\u115f\u1160\u3164\uffa0])[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
// What a browser would read as the start of markup: "<" before a letter, "/", "!" or "?".
const markup = /<[a-zA-Z/!?]/;

/**
 * Whether text holds a hidden or direction-changing character, wherever it sits. Joiners between
 * two visible characters, one variation selector after a visible character and subdivision flags
 * are part of what is shown, so they pass.
 */
export function hasHiddenCharacters(text: string): boolean {
  const shown = text.replace(subdivisionFlag, "\u{1f3f4}");
  return strayJoiner.test(shown) || straySelector.test(shown) || hidden.test(shown);
}

export type TextProblem = "control_characters" | "hidden_characters" | "markup";

/**
 * What is wrong with a piece of text shown to people, if anything: a control character (a newline
 * is allowed only where `newlines` is set), a hidden or direction-changing character, or markup.
 * Answers and every string of a form definition pass the same rule.
 */
export function textProblem(text: string, newlines = false): TextProblem | null {
  if (controls.test(text) || (!newlines && text.includes("\n"))) return "control_characters";
  if (hasHiddenCharacters(text)) return "hidden_characters";
  if (markup.test(text)) return "markup";
  return null;
}

// Names every object has: a field keyed by one would read as present on any answers object.
const objectNames: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(Object.prototype));

type Base = {
  key: string;
  label: string;
  /** Shown under the field. Long-text fields must say what isn't asked for. */
  help?: string;
  required: boolean;
};

export type TextField = Base & { type: "text"; maxLength: number };
export type LongTextField = Base & { type: "longText"; maxLength: number; help: string };
/** A day, `YYYY-MM-DD` in UTC, from `minDaysAhead` to `maxDaysAhead` days after today. */
export type DateField = Base & { type: "date"; minDaysAhead: number; maxDaysAhead: number };
/** First and last day, both counted, at most `maxSpanDays` days long. */
export type DateRangeField = Base & {
  type: "dateRange";
  minDaysAhead: number;
  maxDaysAhead: number;
  maxSpanDays: number;
};
export type IntegerField = Base & { type: "integer"; min: number; max: number };
export type ChoiceField = Base & {
  type: "choice";
  options: readonly { value: string; label: string }[];
};
/** A required checkbox must be ticked, as a confirmation. */
export type CheckboxField = Base & { type: "checkbox" };

export type Field =
  | TextField
  | LongTextField
  | DateField
  | DateRangeField
  | IntegerField
  | ChoiceField
  | CheckboxField;

export type FieldType = Field["type"];

export type Chain = readonly ["manager", "hr"] | readonly ["hr"];

export type FormDefinition = {
  slug: string;
  title: string;
  description: string;
  /** FAQ audience values: "all", "managers", "hr" or a department's id (24 lowercase hex digits). */
  audiences: readonly string[];
  chain: Chain;
  fields: readonly Field[];
};

/** A day's answer for a date range. */
export type DayRange = { start: string; end: string };
export type AnswerValue = string | number | boolean | DayRange;
export type Answers = Record<string, AnswerValue>;

const fieldTypes: ReadonlySet<string> = new Set<FieldType>([
  "text",
  "longText",
  "date",
  "dateRange",
  "integer",
  "choice",
  "checkbox",
]);

const isWholeNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

/** A definition string: present, within its length, and passing the text rule. */
const withinLength = (value: unknown, max: number, min = 1): value is string =>
  typeof value === "string" &&
  value.trim().length >= min &&
  value.length <= max &&
  textProblem(value) === null;

function dayWindowProblems(
  field: { minDaysAhead: unknown; maxDaysAhead: unknown },
  at: string,
): string[] {
  const { minDaysAhead: min, maxDaysAhead: max } = field;
  if (!isWholeNumber(min) || !isWholeNumber(max)) return [`${at}: day window is not whole days`];
  if (min < -fieldCaps.daysBefore || max > fieldCaps.daysAhead || min > max) {
    return [`${at}: day window out of range`];
  }
  return [];
}

function fieldProblems(field: Field, at: string): string[] {
  const problems: string[] = [];
  if (typeof field.key !== "string" || !keyPattern.test(field.key) || objectNames.has(field.key)) {
    problems.push(`${at}: key is not a plain name`);
  } else if (field.key.length > fieldCaps.keyLength) {
    problems.push(`${at}: key too long`);
  }
  if (!withinLength(field.label, fieldCaps.labelLength)) problems.push(`${at}: label`);
  if (field.help !== undefined && !withinLength(field.help, fieldCaps.helpLength)) {
    problems.push(`${at}: help`);
  }
  if (typeof field.required !== "boolean") problems.push(`${at}: required is not a boolean`);
  if (!fieldTypes.has(field.type)) return [...problems, `${at}: unknown type`];

  switch (field.type) {
    case "text":
    case "longText": {
      const cap = field.type === "text" ? fieldCaps.text : fieldCaps.longText;
      if (!isWholeNumber(field.maxLength) || field.maxLength < 1 || field.maxLength > cap) {
        problems.push(`${at}: maxLength out of range`);
      }
      if (field.type === "longText" && field.help === undefined) {
        problems.push(`${at}: long text needs help text`);
      }
      break;
    }
    case "date":
      problems.push(...dayWindowProblems(field, at));
      break;
    case "dateRange": {
      problems.push(...dayWindowProblems(field, at));
      const span = field.maxSpanDays;
      if (!isWholeNumber(span) || span < 1 || span > fieldCaps.daysAhead) {
        problems.push(`${at}: maxSpanDays out of range`);
      }
      break;
    }
    case "integer":
      if (
        !isWholeNumber(field.min) ||
        !isWholeNumber(field.max) ||
        field.min > field.max ||
        field.min < fieldCaps.integerMin ||
        field.max > fieldCaps.integerMax
      ) {
        problems.push(`${at}: integer bounds`);
      }
      break;
    case "choice": {
      const options = Array.isArray(field.options) ? field.options : [];
      if (options.length < fieldCaps.optionsMin || options.length > fieldCaps.optionsMax) {
        problems.push(`${at}: options count`);
      }
      const values = new Set<string>();
      for (const option of options) {
        if (
          typeof option?.value !== "string" ||
          !keyPattern.test(option.value) ||
          option.value.length > fieldCaps.keyLength ||
          !withinLength(option.label, fieldCaps.optionLength)
        ) {
          problems.push(`${at}: option`);
        } else if (values.has(option.value)) {
          problems.push(`${at}: duplicate option`);
        } else {
          values.add(option.value);
        }
      }
      break;
    }
    case "checkbox":
      break;
  }
  return problems;
}

/**
 * Whether a field carries every limit its type needs. The answer check runs only on such fields,
 * so a version stored without a limit can never let an answer through unbounded.
 */
export function hasTypeLimits(field: Field): boolean {
  const whole = (value: unknown) => isWholeNumber(value);
  switch (field.type) {
    case "text":
    case "longText":
      return whole(field.maxLength);
    case "date":
      return whole(field.minDaysAhead) && whole(field.maxDaysAhead);
    case "dateRange":
      return whole(field.minDaysAhead) && whole(field.maxDaysAhead) && whole(field.maxSpanDays);
    case "integer":
      return (
        whole(field.min) &&
        whole(field.max) &&
        field.min >= fieldCaps.integerMin &&
        field.max <= fieldCaps.integerMax
      );
    case "choice":
      return Array.isArray(field.options) && field.options.length >= fieldCaps.optionsMin;
    case "checkbox":
      return true;
    default:
      return false;
  }
}

/** Every problem with a definition; an empty list means it may be published. */
export function checkDefinition(definition: FormDefinition): string[] {
  const problems: string[] = [];
  const { slug, title, description, audiences, chain, fields } = definition;
  if (
    typeof slug !== "string" ||
    slug.length < fieldCaps.slugMin ||
    slug.length > fieldCaps.slugMax ||
    !slugPattern.test(slug)
  ) {
    problems.push("slug");
  }
  if (!withinLength(title, fieldCaps.titleLength)) problems.push("title");
  if (!withinLength(description, fieldCaps.descriptionLength)) problems.push("description");
  if (
    !Array.isArray(audiences) ||
    audiences.length === 0 ||
    audiences.length > fieldCaps.audiences ||
    audiences.some(
      (audience) =>
        typeof audience !== "string" ||
        (!(audienceKinds as readonly string[]).includes(audience) &&
          !departmentIdPattern.test(audience)),
    ) ||
    new Set(audiences).size !== audiences.length
  ) {
    problems.push("audiences");
  }
  const chainText = JSON.stringify(chain);
  if (chainText !== '["manager","hr"]' && chainText !== '["hr"]') problems.push("chain");
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > fieldCaps.fields) {
    problems.push("fields count");
    return problems;
  }
  const keys = new Set<string>();
  fields.forEach((field, index) => {
    const at = `field ${index + 1}`;
    problems.push(...fieldProblems(field, at));
    if (keys.has(field.key)) problems.push(`${at}: duplicate key`);
    keys.add(field.key);
  });
  return problems;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
