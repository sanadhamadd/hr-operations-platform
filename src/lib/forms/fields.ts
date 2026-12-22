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
} as const;

export const keyPattern = /^[a-z][a-zA-Z0-9]*$/;
export const slugPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;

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
  /** FAQ audience values: "all", "managers" or a department id. */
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

const withinLength = (value: unknown, max: number, min = 1): value is string =>
  typeof value === "string" && value.trim().length >= min && value.length <= max;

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
  if (typeof field.key !== "string" || !keyPattern.test(field.key)) {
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
      if (!isWholeNumber(field.min) || !isWholeNumber(field.max) || field.min > field.max) {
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
    audiences.some((audience) => !withinLength(audience, 64)) ||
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
