/*
 * What the ask box's actions return to the browser, and all of it: an FAQ's id, question and
 * answer, and the policy passages it cites, each with its policy's title, the section's heading
 * and body, and a link to the section; never a status, a score, a band, a group or a version id.
 * The action tests pin these keys.
 */

export type ShownPassage = { title: string; heading: string; body: string; href: string };

export type ShownFaq = { id: string; question: string; answer: string; passages: ShownPassage[] };

export type ChatResult =
  | { kind: "answered"; faq: ShownFaq }
  | { kind: "possible"; questionId: string; faqs: ShownFaq[] }
  | { kind: "not_answered" }
  | { kind: "settled"; choice: "answered" | "sent_to_hr" }
  | { kind: "refused" }
  | { kind: "invalid"; reason: "too_short" | "too_long" }
  | { kind: "limit"; limit: number }
  | { kind: "busy" }
  | { kind: "unavailable" }
  | { kind: "forbidden" };

export type ChatAction = (previous: ChatResult | null, form: FormData) => Promise<ChatResult>;

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
