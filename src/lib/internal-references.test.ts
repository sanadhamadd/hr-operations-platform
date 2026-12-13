import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

/*
 * Code, comments, test names and docs state the reason for a choice in plain words. They never
 * point at the planning and review process instead: no task ids, no reviewer finding ids, no
 * reviewer notes, no decision log. Those references mean nothing to a reader of the code, and
 * they go stale when the process moves on.
 *
 * The patterns are built from parts so that this file does not match itself.
 */

const root = process.cwd();

/** Folders and single files the scan reads. Merged migrations are not edited, so they are left out. */
const scannedDirectories = ["src", "tests", "scripts", "docs"];
const scannedFiles = ["eslint.config.mjs", "supabase/config.toml", "README.md", "CONTRIBUTING.md"];
const skippedDirectories = new Set(["node_modules", ".next", "coverage"]);
const textExtensions = /\.(ts|tsx|mts|cts|js|mjs|cjs|json|md|sql|toml|css|ya?ml|sh|txt)$/;

const hunter = "Hun" + "ter";
const decisionLog = "decisions" + "\\.md";

/** Each shape of internal reference, with a name the failure message uses. */
const referencePatterns: ReadonlyArray<readonly [string, RegExp]> = [
  ["a reviewer's name for a finding", new RegExp(hunter)],
  ["the decision log", new RegExp(decisionLog)],
  ["a task id", new RegExp("\\b" + "T\\d+[a-z]\\w*")],
  ["a milestone task id", new RegExp("\\b" + "M\\d+[a-z]\\d*\\b")],
  ["a reviewer's note", new RegExp("\\b[ABC]'s [\\w ]*" + "note \\d+")],
  ["a reviewer's finding", new RegExp("\\b[ABC]'s " + "(finding|nit)\\b")],
  ["a pull request number", new RegExp("\\b(P" + "R|pull " + "request) #?\\d+\\b")],
  ["an engineer's name", new RegExp("Engin" + "eer [ABC]\\b")],
  ["a finding id in parentheses", new RegExp("\\(" + "[ABCDHLMNQ]\\d{1,2}\\)")],
  ["an audit finding id", new RegExp("\\baud" + "it [A-Z]\\d+\\b")],
  ["the owner's defaults list", new RegExp("owner " + "default")],
  ["the planning role", new RegExp("the Man" + "ager")],
];

/** Every reference shape found in `text`, by line. */
function internalReferences(text: string): string[] {
  const found: string[] = [];
  text.split("\n").forEach((line, index) => {
    for (const [name, pattern] of referencePatterns) {
      if (pattern.test(line)) found.push(`line ${index + 1}: ${name}: ${line.trim()}`);
    }
  });
  return found;
}

function filesUnder(directory: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    if (skippedDirectories.has(entry)) return [];
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) return filesUnder(path);
    return textExtensions.test(entry) ? [path] : [];
  });
}

function scannedPaths(): string[] {
  return [
    ...scannedDirectories.flatMap((directory) => filesUnder(join(root, directory))),
    ...scannedFiles.map((file) => join(root, file)),
  ];
}

describe("internal references", () => {
  it.each([
    ["a reviewer's name for a finding", "a fix (" + hunter + " X9 L1)."],
    ["the decision log", "as recorded in decisions" + ".md"],
    ["a task id", "until T" + "10b2 adds it"],
    ["a milestone task id", "built in M" + "2h"],
    ["a milestone task id", "until M" + "6a1 lands"],
    ["a reviewer's finding", "as C's" + " finding said"],
    ["a reviewer's finding", "B's" + " nit"],
    ["a pull request number", "merged in P" + "R 79"],
    ["a pull request number", "see pull " + "request #84"],
    ["a reviewer's note", "B's T" + "8b1 note 3: a create"],
    ["an engineer's name", "(Engin" + "eer C's note)"],
    ["a finding id in parentheses", "fails closed (" + "L3)."],
    ["an audit finding id", "(Day 3 aud" + "it B11)"],
    ["the owner's defaults list", "(owner " + "default 1)"],
    ["the planning role", "the Man" + "ager's decision"],
  ])("finds %s", (shape, line) => {
    expect(internalReferences(line).some((found) => found.includes(shape))).toBe(true);
  });

  it.each([
    ["an ObjectId", '{ _id: "65a1b2c3d4e5f6a7b8c9d0e1" }'],
    ["a section id", "/policies/leave#s-1a2b3c4d5e6f7a8b"],
    ["an ISO time", "2026-12-13T10:00:00Z"],
    ["ordinary words", "TOTP, a T-shirt, an M2 Pro, S3 and (S3), a manager, the managers"],
    ["words near the new shapes", "open a pull request, PRs welcome, Chris's finding, M2 and M10"],
    ["a version", "version 2 (v2), section 3 (of 4)"],
  ])("leaves %s alone", (_shape, line) => {
    expect(internalReferences(line)).toEqual([]);
  });

  it("reads a real set of files", () => {
    const paths = scannedPaths();
    expect(paths.length).toBeGreaterThan(100);
    expect(paths).toContain(join(root, "src", "lib", "internal-references.test.ts"));
    expect(paths).toContain(join(root, "README.md"));
  });

  it("are absent from code, comments, tests and docs: state the reason itself", () => {
    const found = scannedPaths().flatMap((path) =>
      internalReferences(readFileSync(path, "utf8")).map(
        (reference) => `${relative(root, path).split(sep).join("/")} ${reference}`,
      ),
    );
    expect(found).toEqual([]);
  });
});

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
