import type { FaqLink } from "@/components/faq/faq-view";

/*
 * What the ask box's actions return to the browser, and all of it: an FAQ's id, question, answer
 * and policy links, never its status, a score, a band or a group. The action tests pin these keys.
 */

export type ShownFaq = { id: string; question: string; answer: string; links: FaqLink[] };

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
