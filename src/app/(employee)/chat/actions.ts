"use server";

import { linkedPolicyIds, linksOf } from "@/components/faq/faq-view";
import type { ChatResult, ShownFaq } from "@/components/chat/types";
import { sameOriginAction } from "@/lib/auth/request-origin";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { askQuestion, settleQuestion, type AskFaq } from "@/lib/data/access/ask";
import { getPublishedPolicy, listPublishedPolicies } from "@/lib/data/access/policies";

/*
 * The ask box's actions. Each, in this order: refuses a post from another site (statement 1),
 * asks the session for an active member (statement 2), and only then reads its form. The scan in
 * action-scan.test.ts checks the order. What they return is built here key by key, so nothing the
 * data layer adds later reaches the browser unnoticed.
 */

type Capabilities = Awaited<ReturnType<typeof requireEmployeeAccess>>["capabilities"];

/** The FAQs as the browser shows them, with links only to published policy sections. */
async function shown(caps: Capabilities, faqs: readonly AskFaq[]): Promise<ShownFaq[]> {
  const linked = linkedPolicyIds(faqs);
  const published = linked.size > 0 ? await listPublishedPolicies(caps) : [];
  const policies = (
    await Promise.all(
      published
        .filter((policy) => linked.has(policy.id))
        .map((policy) => getPublishedPolicy(caps, policy.slug)),
    )
  ).filter((policy) => policy !== null);
  return faqs.map((faq) => ({
    id: faq.id,
    question: faq.question,
    answer: faq.answer,
    links: linksOf(faq, policies).map(({ href, label }) => ({ href, label })),
  }));
}

/** Logs that an action failed, by the error's name alone: never the question's words. */
const failed = (action: string, error: unknown) =>
  console.error(`The ${action} failed: ${error instanceof Error ? error.name : "unknown error"}.`);

export async function askAction(_previous: unknown, form: FormData): Promise<ChatResult> {
  if (!(await sameOriginAction())) return { kind: "forbidden" };
  const { capabilities } = await requireEmployeeAccess();
  try {
    const result = await askQuestion(capabilities, form.get("question"));
    switch (result.kind) {
      case "answered": {
        const [faq] = await shown(capabilities, [result.faq]);
        return { kind: "answered", faq: faq! };
      }
      case "possible":
        return {
          kind: "possible",
          questionId: result.questionId,
          faqs: await shown(capabilities, result.faqs),
        };
      case "invalid":
        return { kind: "invalid", reason: result.reason };
      case "limit":
        return { kind: "limit", limit: result.limit };
      case "not_answered":
      case "busy":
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

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
