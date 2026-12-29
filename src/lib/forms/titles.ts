/*
 * When two forms' titles read the same, so a list shows something more to tell them apart. Shared
 * by the FAQ editor's form picker and the member's forms list, so both decide it the same way.
 */

/**
 * A title as a reader compares it: case and runs of spaces don't tell two apart, nor does an
 * accented letter written as one character or as a letter and its accent.
 */
export function readAs(title: string): string {
  return title.normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase("en");
}

/**
 * Whether a title reads the same as another in this list. Entries with the same key are one form,
 * so a form never clashes with itself.
 */
export function clashingTitles(
  entries: readonly { key: string; title: string }[],
): (title: string) => boolean {
  const keys = new Map<string, Set<string>>();
  for (const { key, title } of entries) {
    const read = readAs(title);
    keys.set(read, (keys.get(read) ?? new Set()).add(key));
  }
  return (title) => (keys.get(readAs(title))?.size ?? 0) > 1;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
