import { answersHiddenWords } from "./labels";

/**
 * The notice on a decision page while the access log can't record an opening: the answers and
 * notes are hidden. While the request waits, it adds what that means on this page: the manager's
 * page can't decide; HR's can't approve or reject, and may still skip or close. A request that has
 * ended offers no decision, so nothing more is said.
 */
export function AnswersHidden({
  shown,
  page,
  waiting,
}: {
  shown: boolean;
  page: "manager" | "hr";
  waiting: boolean;
}) {
  if (!shown) return null;
  return (
    <p role="alert">
      {answersHiddenWords.hidden}
      {waiting ? ` ${answersHiddenWords[page]}` : null}
    </p>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
