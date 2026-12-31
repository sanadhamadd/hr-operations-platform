import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { anonymisedLabel, displayName, formatDate } from "@/components/people/format";
import {
  RejectSuggestionForm,
  type SuggestionStanding,
} from "@/components/suggestions/reject-suggestion-form";
import {
  mergedNotice,
  staleSuggestionWords,
  wordsHiddenNotice,
} from "@/components/suggestions/suggestion-words";
import { PageHeader } from "@/components/ui/page-header";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { requireHrAccess, sensitiveChangeFreshSeconds } from "@/lib/auth/session";
import { freshChallengePath, freshProof } from "@/lib/auth/two-factor";
import { openSuggestion } from "@/lib/data/access/suggestions";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

export const metadata: Metadata = { title: "FAQ suggestion" };
export const dynamic = "force-dynamic";

const suggestionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/*
 * One FAQ suggestion, for HR to decide: the employee's reason and offered wording beside the FAQ
 * as it is now, and a reject with a note. The only read of the words is openSuggestion, which
 * records the opening and withholds the words while it can't; a suggestion withdrawn before any
 * decision shows neither its words nor who sent it. Rejecting needs a recent code, so the form
 * asks for one before its field is shown, and it stays mounted through every reload, so what HR
 * typed is never lost to a result, a stale page or a code that ran out.
 */
export default async function SuggestionPage({ params }: PageProps<"/admin/suggestions/[id]">) {
  const { capabilities, assurance } = await requireHrAccess();
  const { id } = await params;
  if (!suggestionIdPattern.test(id)) notFound();
  const page = `/admin/suggestions/${id}`;
  const suggestion = await orUnavailable(openSuggestion(capabilities, id));
  if (suggestion === unavailable) return <ReadUnavailable title="FAQ suggestion" />;
  if (!suggestion) notFound();

  const standing: SuggestionStanding =
    suggestion.state === "pending"
      ? "waiting"
      : suggestion.state === "approved" || suggestion.state === "rejected"
        ? "decided"
        : suggestion.state;
  const hidden = suggestion.textHidden === "recording_down";
  const fresh = freshProof(assurance, sensitiveChangeFreshSeconds);
  const codeLink = freshChallengePath(page);
  // Merged: the numbers belong to different FAQs, so only the merged notice is said. Otherwise the
  // content number is compared, never the editing version: a confirm writes a new content version,
  // so what moves the editing version alone is marking for review or re-pointing a merge.
  const merged = suggestion.faq !== null && suggestion.faq.id !== suggestion.faqId;

  return (
    <>
      <PageHeader
        title="FAQ suggestion"
        description={`Sent ${formatDate(suggestion.createdAt)}.`}
      />
      {standing === "withdrawn" ? (
        <p>{staleSuggestionWords.withdrawn}</p>
      ) : (
        <>
          <p>
            From{" "}
            {suggestion.suggester?.name
              ? displayName({ name: suggestion.suggester.name })
              : anonymisedLabel}
          </p>
          {standing === "waiting" ? (
            <p>Waits for a decision until {formatDate(suggestion.expiresAt)}.</p>
          ) : standing === "decided" ? (
            <p>{suggestion.state === "approved" ? "Approved." : "Rejected."}</p>
          ) : (
            <p>{staleSuggestionWords.expired}</p>
          )}
          {hidden ? (
            <p role="alert">{wordsHiddenNotice}</p>
          ) : suggestion.text ? (
            <section aria-labelledby="their-words">
              <h2 id="their-words">What the employee suggests</h2>
              <h3>Their reason</h3>
              <blockquote>
                <p>{suggestion.text.reason}</p>
              </blockquote>
              <h3>Their wording for the answer</h3>
              {suggestion.text.wording ? (
                <blockquote>
                  <p>{suggestion.text.wording}</p>
                </blockquote>
              ) : (
                <p>No wording offered.</p>
              )}
              {suggestion.state === "rejected" && suggestion.text.decisionNote ? (
                <>
                  <h3>HR&apos;s note</h3>
                  <p>{suggestion.text.decisionNote}</p>
                </>
              ) : null}
            </section>
          ) : (
            <p>The employee&apos;s words are no longer kept.</p>
          )}
        </>
      )}
      {suggestion.faq ? (
        <section aria-labelledby="faq-now">
          <h2 id="faq-now">The FAQ now</h2>
          {merged ? <p>{mergedNotice}</p> : null}
          <h3>{suggestion.faq.question}</h3>
          <p>{suggestion.faq.answer}</p>
          <p>
            {merged
              ? null
              : suggestion.faq.number === suggestion.faqVersionNumber
                ? "The FAQ hasn't changed since the employee saw it. "
                : `The employee saw version ${suggestion.faqVersionNumber}; it is now version ${suggestion.faq.number}. `}
            <Link href={`/admin/faq/${suggestion.faq.id}`} prefetch={false}>
              Open the FAQ
            </Link>
          </p>
        </section>
      ) : (
        <p>No published FAQ is left for this suggestion.</p>
      )}
      {standing === "waiting" && !hidden ? (
        <p>Rejecting tells the employee, with your note.</p>
      ) : null}
      <RejectSuggestionForm key={id} suggestion={{ id, standing, hidden, fresh, codeLink }} />
      <p>
        <Link href="/admin/inbox" prefetch={false}>
          Back to the inbox
        </Link>
      </p>
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
