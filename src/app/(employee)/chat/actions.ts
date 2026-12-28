"use server";

import type { ChatResult, ShownFaq, ShownForm, ShownPassage } from "@/components/chat/types";
import { sectionAnchor } from "@/components/policies/policy-view";
import { sameOriginAction } from "@/lib/auth/request-origin";
import { requireEmployeeAccess } from "@/lib/auth/session";
import type { Answer, Passage } from "@/lib/data/access/answers";
import type { FormLink } from "@/lib/data/access/faqs";
import { askQuestion, markQuestionHelpful, settleQuestion } from "@/lib/data/access/ask";

/*
 * The ask box's actions. Each, in this order: refuses a post from another site (statement 1),
 * asks the session for an active member (statement 2), and only then reads its form. The scan in
 * action-scan.test.ts checks the order. What they return is built here key by key, so nothing the
 * data layer adds later reaches the browser unnoticed.
 */

/**
 * An evidence answer as the browser shows it. The data layer built it for this asker and checked
 * its citations, so its passages are from each policy's current published version.
 */
const shownPassage = (passage: Passage): ShownPassage => ({
  title: passage.title,
  heading: passage.heading,
  body: passage.body,
  href: `/policies/${passage.slug}#${sectionAnchor(passage.sectionId)}`,
});

/** A suggested form as the browser shows it; the data layer checked it is one the asker may use. */
const shownForm = (form: FormLink | null): ShownForm | null =>
  form ? { title: form.title, href: `/forms/${form.slug}` } : null;

const shown = (answer: Answer): ShownFaq => ({
  id: answer.faq.id,
  question: answer.faq.question,
  answer: answer.faq.answer,
  underReview: answer.faq.underReview === true,
  passages: answer.passages.map(shownPassage),
  form: shownForm(answer.form),
});

/** Logs that an action failed, by the error's name alone: never the question's words. */
const failed = (action: string, error: unknown) =>
  console.error(`The ${action} failed: ${error instanceof Error ? error.name : "unknown error"}.`);

export async function askAction(_previous: unknown, form: FormData): Promise<ChatResult> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  const { capabilities } = await requireEmployeeAccess();
  try {
    const result = await askQuestion(capabilities, form.get("question"));
    switch (result.kind) {
      case "answered":
        return { kind: "answered", questionId: result.questionId, faq: shown(result.answer) };
      case "possible":
        return {
          kind: "possible",
          questionId: result.questionId,
          faqs: result.answers.map(shown),
        };
      case "invalid":
        return { kind: "invalid", reason: result.reason };
      case "limit":
        return { kind: "limit", limit: result.limit };
      case "clarify":
        return { kind: "clarify", passages: result.passages.map(shownPassage) };
      case "out_of_scope":
      case "busy":
      case "crowded":
      case "unavailable":
        return { kind: result.kind };
    }
  } catch (error) {
    failed("ask", error);
    return { kind: "unavailable" };
  }
}

export async function settleAction(_previous: unknown, form: FormData): Promise<ChatResult> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  const { capabilities } = await requireEmployeeAccess();
  try {
    const choice = form.get("choice");
    // The FAQ chosen is only the asker's choice: the question service accepts it only if it was
    // one of those offered for this question.
    const result = await settleQuestion(
      capabilities,
      form.get("questionId"),
      choice,
      choice === "answered" ? form.get("faqId") : undefined,
    );
    return result.kind === "settled"
      ? { kind: "settled", choice: result.choice }
      : { kind: result.kind };
  } catch (error) {
    failed("settle", error);
    return { kind: "unavailable" };
  }
}

/** "yes" and "no" as the prompt posts them; anything else is no answer at all. */
const helpfulOf = (value: FormDataEntryValue | null) =>
  value === "yes" ? true : value === "no" ? false : undefined;

/** "Was this answered?": the asker's yes or no for their answered question, kept once. */
export async function markAction(_previous: unknown, form: FormData): Promise<ChatResult> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  const { capabilities } = await requireEmployeeAccess();
  try {
    const result = await markQuestionHelpful(
      capabilities,
      form.get("questionId"),
      helpfulOf(form.get("helpful")),
    );
    return result.kind === "marked"
      ? { kind: "marked", helpful: result.helpful }
      : { kind: result.kind };
  } catch (error) {
    failed("mark", error);
    return { kind: "unavailable" };
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
