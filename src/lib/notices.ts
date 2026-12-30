/*
 * What a notice says and where it opens, worked out from its stored kind and what it points to.
 * A notice holds no address and no words: the sentence comes from this fixed table, and the page
 * from the kind and the id alone, so nothing in a form or a link can change where it goes. Opening
 * always lands on the current page of what the notice names, which checks access again.
 */

export type NoticeTarget = { kind: string; ref: { type: string; id: string } };

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const objectIdPattern = /^[0-9a-f]{24}$/;

/** The fixed sentence for each kind; nothing about the request, question or person is shown. */
export const noticeSentences: Readonly<Record<string, string>> = {
  "request.waiting": "A request is waiting for your decision",
  "request.moved_to_hr": "Your request moved on to HR",
  "request.approved": "Your request was approved",
  "request.rejected": "Your request was rejected",
  "request.closed": "Your request was closed",
  "question.answered": "HR answered a question you asked",
  "suggestion.approved": "HR approved your FAQ suggestion",
  "suggestion.rejected": "HR rejected your FAQ suggestion",
};

/** The sentence for a kind, or a plain one for a kind this version doesn't know. */
export function noticeSentence(kind: string): string {
  return Object.hasOwn(noticeSentences, kind) ? noticeSentences[kind]! : "You have a notice";
}

/**
 * The page a notice opens, or null when the kind and what it points to don't fit together, so a
 * malformed notice opens nothing rather than somewhere unexpected.
 */
export function noticePage({ kind, ref }: NoticeTarget): string | null {
  if (kind === "request.waiting") {
    return ref.type === "request" && uuidPattern.test(ref.id) ? `/approvals/${ref.id}` : null;
  }
  if (kind.startsWith("request.") && Object.hasOwn(noticeSentences, kind)) {
    return ref.type === "request" && uuidPattern.test(ref.id) ? `/requests/${ref.id}` : null;
  }
  if (kind === "question.answered") {
    // The FAQ page follows its one-hop redirect when the FAQ was merged or split.
    return ref.type === "faq" && objectIdPattern.test(ref.id) ? `/faq/${ref.id}` : null;
  }
  if (kind === "suggestion.approved" || kind === "suggestion.rejected") {
    return ref.type === "suggestion" && uuidPattern.test(ref.id)
      ? "/questions#my-suggestions"
      : null;
  }
  return null;
}

/** An unread count as the bell shows it: past 99, "99+". */
export function unreadLabel(unread: number): string {
  return unread > 99 ? "99+" : String(unread);
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
