import type { Metadata } from "next";
import Link from "next/link";

import { MySuggestions } from "@/components/questions/my-suggestions";
import { ReadUnavailable } from "@/components/ui/read-unavailable";
import { PageHeader } from "@/components/ui/page-header";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { myQuestions, type MyQuestion } from "@/lib/data/access/questions";
import { mySuggestions } from "@/lib/data/access/suggestions";
import { orUnavailable, unavailable } from "@/lib/data/access/unavailable";

import { withdrawSuggestionAction } from "./actions";

export const metadata: Metadata = { title: "My questions" };
// Read on every request, so an answer that may have changed since is shown so now.
export const dynamic = "force-dynamic";

const outcomeWords: Record<MyQuestion["outcome"], string> = {
  answered: "Answered",
  possible: "Possible answers offered",
  not_answered: "Sent to HR",
  sent_to_hr: "Sent to HR",
};

const dayFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

/**
 * What has happened to the answer since, if anything: no FAQ's words or id, only the fact. A newer
 * version may carry no new words, as when HR confirms an FAQ, so a change is only a "may".
 */
function answerNote(question: MyQuestion) {
  if (question.answerGone) return <p>This answer is no longer available.</p>;
  if (question.answerChanged) {
    return (
      <p>
        This answer may have changed: <Link href="/chat">ask again</Link>.
      </p>
    );
  }
  return null;
}

export default async function MyQuestionsPage() {
  const { capabilities } = await requireEmployeeAccess();
  // An outage shows as unavailable, never as "no questions in the last 90 days". The suggestions
  // are read beside them, and an outage of theirs is said in their own section alone.
  const [questions, suggestions] = await Promise.all([
    orUnavailable(myQuestions(capabilities)),
    orUnavailable(mySuggestions(capabilities), null),
  ]);
  if (questions === unavailable) return <ReadUnavailable title="My questions" />;

  return (
    <>
      <PageHeader
        title="My questions"
        description="The questions you asked in the last 90 days. After that, their words are deleted."
      />
      {questions.length === 0 ? (
        <p>You have not asked any questions in the last 90 days.</p>
      ) : (
        <ul>
          {questions.map((question) => (
            <li key={question.id}>
              <p>{question.text}</p>
              <p>
                {outcomeWords[question.outcome]}, {dayFormat.format(question.askedOn)}
              </p>
              {answerNote(question)}
            </li>
          ))}
        </ul>
      )}
      <MySuggestions suggestions={suggestions} withdraw={withdrawSuggestionAction} />
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
