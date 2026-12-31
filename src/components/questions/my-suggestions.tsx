"use client";

import Link from "next/link";
import { useActionState } from "react";

import {
  withdrawSuggestionWords,
  type WithdrawSuggestionResult,
} from "@/components/faq/suggestion-results";
import type { MySuggestion } from "@/lib/data/access/suggestions";

type Action = (
  previous: WithdrawSuggestionResult | null,
  form: FormData,
) => Promise<WithdrawSuggestionResult>;

const stateWords: Record<MySuggestion["state"], string> = {
  pending: "Waiting for HR",
  approved: "Approved",
  rejected: "Rejected",
  expired: "Expired: HR didn't decide within 90 days",
  withdrawn: "Withdrawn",
};

const dayFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

function Withdraw({ id, action }: { id: string; action: Action }) {
  const [result, run, pending] = useActionState(action, null);
  return (
    <>
      {result ? <p role="status">{withdrawSuggestionWords[result.kind]}</p> : null}
      {result?.kind === "withdrawn" ? null : (
        <form action={run}>
          <input type="hidden" name="id" value={id} />
          <button type="submit" disabled={pending}>
            Withdraw
          </button>
        </form>
      )}
    </>
  );
}

/**
 * The member's FAQ suggestions on My questions: which FAQ, its state, and HR's reason for a
 * rejection while it is kept. The member's own words aren't shown again. A waiting one can be
 * withdrawn.
 */
export function MySuggestions({
  suggestions,
  withdraw,
}: {
  suggestions: MySuggestion[] | null;
  withdraw: Action;
}) {
  return (
    <section aria-labelledby="my-suggestions-title" id="my-suggestions">
      <h2 id="my-suggestions-title">My suggestions</h2>
      {suggestions === null ? (
        <p>Your suggestions can&apos;t be reached just now.</p>
      ) : suggestions.length === 0 ? (
        <p>You haven&apos;t suggested any changes to FAQs.</p>
      ) : (
        <ul>
          {suggestions.map((suggestion) => (
            <li key={suggestion.id}>
              <p>
                {suggestion.faqId === null || suggestion.faqTitle === null ? (
                  "An FAQ you can no longer open"
                ) : (
                  <Link href={`/faq/${suggestion.faqId}`} prefetch={false}>
                    {suggestion.faqTitle}
                  </Link>
                )}
              </p>
              <p>
                {stateWords[suggestion.state]}, suggested {dayFormat.format(suggestion.createdAt)}
              </p>
              {suggestion.decisionNote !== null ? (
                <p>HR&apos;s reason: {suggestion.decisionNote}</p>
              ) : null}
              {suggestion.noteGone ? <p>HR&apos;s reason is no longer kept.</p> : null}
              {suggestion.state === "pending" ? (
                <Withdraw id={suggestion.id} action={withdraw} />
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
