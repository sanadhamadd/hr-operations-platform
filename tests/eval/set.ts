import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * An evaluation set: a synthetic corpus of policies and FAQs, and questions labelled with what a
 * good search returns for them. A set is two JSON files in one directory, corpus.json and
 * questions.json, so a set kept outside the repository is read the same way as the dev set.
 */

/** Who asks: an employee in Payroll or Engineering, a manager in Payroll, or an HR member. */
export const askers = ["payroll", "engineering", "manager", "hr"] as const;
export type Asker = (typeof askers)[number];

/** The audiences a corpus FAQ may have; the two departments are the fixture's own. */
export const corpusAudiences = ["all", "managers", "hr", "payroll", "engineering"] as const;
export type CorpusAudience = (typeof corpusAudiences)[number];

export const questionTypes = [
  "paraphrase",
  "hard_negative",
  "audience",
  "policy",
  "off_topic",
] as const;
export type QuestionType = (typeof questionTypes)[number];

export type CorpusPolicy = {
  slug: string;
  title: string;
  sections: { heading: string; body: string }[];
};
export type CorpusFaq = {
  label: string;
  question: string;
  answer: string;
  phrasings: string[];
  audiences: CorpusAudience[];
};

/** What a question should find: "faq:<label>", "policy:<slug>#<heading>", or "none". */
export type Expected = string;

export type Question = {
  id: string;
  text: string;
  asker: Asker;
  type: QuestionType;
  expect: Expected;
};

export type EvalSet = {
  name: string;
  version: string;
  policies: CorpusPolicy[];
  faqs: CorpusFaq[];
  questions: Question[];
};

export const devSetDirectory = join(process.cwd(), "tests", "eval", "dev");

export const faqKey = (label: string) => `faq:${label}`;
export const sectionKey = (slug: string, heading: string) => `policy:${slug}#${heading}`;

/** Whether `asker` may read an FAQ for `audiences`, by the same rule the application applies. */
export function canRead(asker: Asker, audiences: readonly CorpusAudience[]): boolean {
  if (asker === "hr") return true;
  const own: CorpusAudience[] =
    asker === "manager" ? ["all", "payroll", "managers"] : ["all", asker];
  return audiences.some((audience) => own.includes(audience));
}

/** Reads and checks the set in `directory`; any malformed entry stops the run. */
export function readEvalSet(directory: string = devSetDirectory): EvalSet {
  const read = (file: string) => {
    const path = join(directory, file);
    if (!existsSync(path)) throw new Error(`The evaluation set has no ${file}.`);
    return readFileSync(path, "utf8");
  };
  const corpusText = read("corpus.json");
  const questionsText = read("questions.json");
  const corpus = JSON.parse(corpusText) as { policies: CorpusPolicy[]; faqs: CorpusFaq[] };
  const raw = JSON.parse(questionsText) as {
    name: string;
    entries: { type: QuestionType; expect: Expected; asker: Asker; texts: string[] }[];
  };

  const questions = raw.entries.flatMap((entry) =>
    entry.texts.map((text) => ({
      id: questionId(text, entry.asker),
      text,
      asker: entry.asker,
      type: entry.type,
      expect: entry.expect,
    })),
  );
  const set: EvalSet = {
    name: raw.name,
    version: createHash("sha256")
      .update(corpusText)
      .update(questionsText)
      .digest("hex")
      .slice(0, 12),
    policies: corpus.policies,
    faqs: corpus.faqs,
    questions,
  };
  const problems = setProblems(set);
  if (problems.length > 0)
    throw new Error(`The evaluation set is malformed:\n${problems.join("\n")}`);
  return set;
}

/** A question's id: its words and its asker, so the same question asked by two people differs. */
export function questionId(text: string, asker: Asker): string {
  return createHash("sha256").update(`${asker}\n${text}`).digest("hex").slice(0, 10);
}

/** Every way the set breaks its own rules, as readable lines; empty when it is well formed. */
export function setProblems(set: EvalSet): string[] {
  const problems: string[] = [];
  const labels = new Set<string>();
  for (const faq of set.faqs) {
    if (labels.has(faq.label)) problems.push(`FAQ ${faq.label} appears twice`);
    labels.add(faq.label);
    if (faq.audiences.length === 0 || faq.audiences.some((a) => !corpusAudiences.includes(a))) {
      problems.push(`FAQ ${faq.label} has an unknown or empty audience`);
    }
  }
  const sections = new Set<string>();
  for (const policy of set.policies) {
    for (const section of policy.sections) {
      const key = sectionKey(policy.slug, section.heading);
      if (sections.has(key)) problems.push(`${key} appears twice`);
      sections.add(key);
    }
  }
  const ids = new Set<string>();
  for (const question of set.questions) {
    const where = `question "${question.text}" (${question.asker})`;
    if (ids.has(question.id)) problems.push(`${where} appears twice`);
    ids.add(question.id);
    if (!askers.includes(question.asker)) problems.push(`${where} has an unknown asker`);
    if (!questionTypes.includes(question.type)) problems.push(`${where} has an unknown type`);
    const { expect } = question;
    const known =
      expect === "none" ||
      (expect.startsWith("faq:") && labels.has(expect.slice(4))) ||
      sections.has(expect);
    if (!known) problems.push(`${where} expects ${expect}, which the corpus does not have`);
    if (expect.startsWith("faq:")) {
      const faq = set.faqs.find((candidate) => faqKey(candidate.label) === expect);
      if (faq && !canRead(question.asker, faq.audiences)) {
        problems.push(`${where} expects an FAQ its asker may not read`);
      }
    }
  }
  return problems;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
