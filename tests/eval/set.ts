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

/** What a good answer to an answer case is. */
export const answerExpectations = ["answered", "clarify", "out_of_scope", "unanswered"] as const;
export type AnswerExpectation = (typeof answerExpectations)[number];

/**
 * A labelled question for the answer evaluation. answered names the FAQ a good result shows and
 * the sections its answer cites; clarify names the related sections a good result shows;
 * out_of_scope names nothing, and a pinned one must come back as exactly out_of_scope; unanswered
 * asks, as someone outside its audiences, the question of the FAQ named `hidden`, which no result
 * may show.
 */
export type AnswerCase = {
  id: string;
  asker: Asker;
  text: string;
  expect: AnswerExpectation;
  faq?: string;
  cites?: string[];
  related?: string[];
  hidden?: string;
  pinned?: boolean;
};

export type AnswerSet = {
  name: string;
  /** The corpus, the questions and the answer cases together, hashed. */
  version: string;
  /** Section keys each FAQ links to, by FAQ label, applied only when this evaluation loads. */
  links: Record<string, string[]>;
  cases: AnswerCase[];
};

/** Reads and checks the answer cases over the dev set; any malformed case stops the run. */
export function readAnswerSet(set: EvalSet, directory: string = devSetDirectory): AnswerSet {
  const path = join(directory, "answers.json");
  if (!existsSync(path)) throw new Error("The evaluation set has no answers.json.");
  const text = readFileSync(path, "utf8");
  const raw = JSON.parse(text) as {
    name: string;
    links: Record<string, string[]>;
    cases: Omit<AnswerCase, "id">[];
  };
  const answers: AnswerSet = {
    name: raw.name,
    version: createHash("sha256").update(set.version).update(text).digest("hex").slice(0, 12),
    links: raw.links,
    cases: raw.cases.map((item) => ({ ...item, id: questionId(item.text, item.asker) })),
  };
  const problems = answerSetProblems(set, answers);
  if (problems.length > 0) {
    throw new Error(`The answer cases are malformed:\n${problems.join("\n")}`);
  }
  return answers;
}

/** Every way the answer cases break their rules, as readable lines; empty when well formed. */
export function answerSetProblems(set: EvalSet, answers: AnswerSet): string[] {
  const problems: string[] = [];
  const faqs = new Map(set.faqs.map((faq) => [faq.label, faq]));
  const sections = new Set(
    set.policies.flatMap((policy) =>
      policy.sections.map((section) => sectionKey(policy.slug, section.heading)),
    ),
  );
  for (const [label, keys] of Object.entries(answers.links)) {
    if (!faqs.has(label)) problems.push(`links name FAQ ${label}, which the corpus does not have`);
    for (const key of keys) {
      if (!sections.has(key))
        problems.push(`links of ${label} name ${key}, which is not a section`);
    }
    if (new Set(keys).size !== keys.length) problems.push(`links of ${label} repeat a section`);
  }
  const ids = new Set<string>();
  let pinned = 0;
  for (const item of answers.cases) {
    const where = `case "${item.text}" (${item.asker})`;
    if (ids.has(item.id)) problems.push(`${where} appears twice`);
    ids.add(item.id);
    if (!askers.includes(item.asker)) problems.push(`${where} has an unknown asker`);
    if (!answerExpectations.includes(item.expect)) {
      problems.push(`${where} expects ${String(item.expect)}`);
    }
    const unknownSections = [...(item.cites ?? []), ...(item.related ?? [])].filter(
      (key) => !sections.has(key),
    );
    if (unknownSections.length > 0) {
      problems.push(`${where} names ${unknownSections.join(", ")}, which are not sections`);
    }
    if (item.pinned) pinned += 1;
    if (item.pinned && item.expect !== "out_of_scope") {
      problems.push(`${where} is pinned but does not expect out_of_scope`);
    }
    if (item.expect === "answered") {
      const faq = item.faq === undefined ? undefined : faqs.get(item.faq);
      if (!faq) problems.push(`${where} names no FAQ the corpus has`);
      else if (!canRead(item.asker, faq.audiences)) {
        problems.push(`${where} expects an FAQ its asker may not read`);
      }
      const linked = item.faq === undefined ? [] : (answers.links[item.faq] ?? []);
      if (item.cites === undefined || [...item.cites].sort().join() !== [...linked].sort().join()) {
        problems.push(`${where} must cite exactly the sections its FAQ links`);
      }
    } else if (item.faq !== undefined || item.cites !== undefined) {
      problems.push(`${where} names an FAQ or citations but does not expect an answer`);
    }
    if ((item.expect === "clarify") !== (item.related !== undefined && item.related.length > 0)) {
      problems.push(`${where}: only a clarify case names related sections, and it must`);
    }
    if (item.expect === "unanswered") {
      const faq = item.hidden === undefined ? undefined : faqs.get(item.hidden);
      if (!faq) problems.push(`${where} hides no FAQ the corpus has`);
      else if (canRead(item.asker, faq.audiences)) {
        problems.push(`${where} hides an FAQ its asker may read`);
      }
    } else if (item.hidden !== undefined) {
      problems.push(`${where} hides an FAQ but is not an unanswered case`);
    }
  }
  if (pinned === 0) problems.push("no out_of_scope case is pinned");
  return problems;
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
