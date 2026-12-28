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
/*
 * Hidden text. Rather than list the characters that show nothing, the rule refuses whole Unicode
 * categories and then allows back, one by one, the invisible characters that shape what is shown,
 * each only where it does so:
 * - refused outright: format characters, private use, unassigned code points and noncharacters,
 *   lone surrogates, every default-ignorable code point, and the Hangul fillers;
 * - a zero-width joiner joins two emoji, or two letters of an Indic or Arabic-script word; a
 *   zero-width non-joiner sits between two letters of an Indic or Arabic-script word;
 * - a variation selector follows the one kind of character it has variants for: U+FE0E and
 *   U+FE0F an emoji or keycap base, U+FE00 to U+FE0D and the ideographic ones a Han character,
 *   the Mongolian ones a Mongolian letter; so there is at most one, and never on plain letters;
 * - a combining mark follows a letter or number, at most four in a row; the keycap mark follows a
 *   digit, "#" or "*";
 * - a subdivision flag (the black flag, two to seven tag letters or digits, the cancel tag) is
 *   the one tag sequence shown as anything.
 * Control characters are left to the control check, which allows a newline where one may be.
 */
const zwj = "\u200d";
const zwnj = "\u200c";
const subdivisionFlag = /\u{1f3f4}[\u{e0030}-\u{e0039}\u{e0061}-\u{e007a}]{2,7}\u{e007f}/gu;
const ignorable =
  /[\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\u115f\u1160\u3164\uffa0]/u;
const emojiSelectors = /[\ufe0e\ufe0f]/u;
const hanSelectors = /[\ufe00-\ufe0d\u{e0100}-\u{e01ef}]/u;
const mongolianSelectors = /[\u180b-\u180d\u180f]/u;
const emojiBase = /[\p{Extended_Pictographic}\p{Emoji}]/u;
const emojiModifier = /\p{Emoji_Modifier}/u;
const pictographic = /\p{Extended_Pictographic}/u;
const han = /\p{Script=Han}/u;
const mongolian = /\p{Script=Mongolian}/u;
const indic =
  /[\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}]/u;
const arabic = /\p{Script=Arabic}/u;
const letter = /\p{L}/u;
const letterOrMark = /[\p{L}\p{M}]/u;
const base = /[\p{L}\p{N}]/u;
const mark = /\p{M}/u;
const keycapBase = /^[0-9#*]$/;
const keycap = "\u20e3";
const marksInARow = 4;
// What a value needs to say anything: a letter, number, punctuation or symbol, but not the blank
// Braille pattern, which draws as nothing.
const content = /[\p{L}\p{N}\p{P}\p{S}]/u;
const blankBraille = /\u2800/gu;
// What a browser would read as the start of markup: "<" before a letter, "/", "!" or "?".
const markup = /<[a-zA-Z/!?]/;

const isEither = (pattern: RegExp, a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && pattern.test(a) && pattern.test(b);

/** A joiner or non-joiner between two letters (or a letter's marks) of one Indic or Arabic word. */
function joinsWord(before: string | undefined, after: string | undefined): boolean {
  if (!before || !after || !letterOrMark.test(before) || !letterOrMark.test(after)) return false;
  return isEither(indic, before, after) || isEither(arabic, before, after);
}

/** A joiner between two emoji: the one before may carry a selector or a skin tone. */
function joinsEmoji(chars: readonly string[], at: number): boolean {
  let before = at - 1;
  while (before >= 0 && (chars[before] === "\ufe0f" || emojiModifier.test(chars[before]!))) {
    before -= 1;
  }
  const after = chars[at + 1];
  return before >= 0 && pictographic.test(chars[before]!) && !!after && pictographic.test(after);
}

/** Whether the character at `at` is invisible where it stands. */
function hiddenAt(chars: readonly string[], at: number): boolean {
  const char = chars[at]!;
  const before = chars[at - 1];
  if (char === zwj) return !joinsEmoji(chars, at) && !joinsWord(before, chars[at + 1]);
  if (char === zwnj) return !joinsWord(before, chars[at + 1]);
  if (emojiSelectors.test(char)) return !before || !emojiBase.test(before);
  if (hanSelectors.test(char)) return !before || !han.test(before);
  if (mongolianSelectors.test(char)) {
    return !before || !mongolian.test(before) || !letter.test(before);
  }
  if (char === keycap) {
    const digit = before === "\ufe0f" ? chars[at - 2] : before;
    return !digit || !keycapBase.test(digit);
  }
  if (ignorable.test(char)) return true;
  if (mark.test(char)) {
    // Back over this run of marks (and the joiners some scripts put among them) to its base.
    let marks = 1;
    let back = at - 1;
    while (back >= 0 && (mark.test(chars[back]!) || chars[back] === zwj || chars[back] === zwnj)) {
      if (mark.test(chars[back]!)) marks += 1;
      back -= 1;
    }
    return marks > marksInARow || back < 0 || !base.test(chars[back]!);
  }
  return false;
}

/**
 * Whether text holds a character that shows nothing or changes how text reads, where it stands:
 * see the rule above. Control characters are not counted; the control check refuses them.
 */
export function hasHiddenCharacters(text: string): boolean {
  const chars = [...text.replace(subdivisionFlag, "\u{1f3f4}")];
  return chars.some((_, at) => hiddenAt(chars, at));
}

/** Whether text says anything: one letter, number, punctuation mark or symbol that draws. */
export const hasContent = (text: string) => content.test(text.replace(blankBraille, ""));

export type TextProblem = "control_characters" | "hidden_characters" | "markup";

/**
 * What is wrong with a piece of text shown to people, if anything: a control character (a newline
 * is allowed only where `newlines` is set), a hidden or direction-changing character, or markup.
 * Answers and every string of a form definition pass the same rule.
 */
export function textProblem(text: string, newlines = false): TextProblem | null {
  if (controls.test(text) || (!newlines && text.includes("\n"))) return "control_characters";
  if (hasHiddenCharacters(text)) return "hidden_characters";
  // Checked on the compatibility form too, so a fullwidth or small "<" counts as markup.
  if (markup.test(text) || markup.test(text.normalize("NFKC"))) return "markup";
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
