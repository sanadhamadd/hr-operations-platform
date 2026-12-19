/*
 * What the ask box's actions return to the browser, and all of it: an FAQ's id, question and
 * answer, whether HR is reviewing it, and the policy passages it cites, each with its policy's
 * title, the section's heading and body, and a link to the section; for a question no FAQ answers,
 * only the related passages. An answered or possible result carries its question's id, which the
 * asker posts back to settle it or to say whether it was answered. Never a status, a score, a
 * band, a group or a version id. The action tests pin these keys.
 */

export type ShownPassage = { title: string; heading: string; body: string; href: string };

export type ShownFaq = {
  id: string;
  question: string;
  answer: string;
  /** True while HR reviews the answer after a policy it cites changed. */
  underReview: boolean;
  passages: ShownPassage[];
};

export type ChatResult =
  | { kind: "answered"; questionId: string; faq: ShownFaq }
  | { kind: "possible"; questionId: string; faqs: ShownFaq[] }
  | { kind: "clarify"; passages: ShownPassage[] }
  | { kind: "out_of_scope" }
  | { kind: "settled"; choice: "answered" | "sent_to_hr" }
  | { kind: "marked"; helpful: boolean }
  | { kind: "refused" }
  | { kind: "invalid"; reason: "too_short" | "too_long" }
  | { kind: "limit"; limit: number }
  | { kind: "busy" }
  | { kind: "crowded" }
  | { kind: "unavailable" }
  | { kind: "forbidden" };

export type ChatAction = (previous: ChatResult | null, form: FormData) => Promise<ChatResult>;

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
