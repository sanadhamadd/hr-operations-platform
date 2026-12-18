import type { Metadata } from "next";
import Link from "next/link";

import { PageHeader } from "@/components/ui/page-header";
import { requireEmployeeAccess } from "@/lib/auth/session";
import { myQuestions, type MyQuestion } from "@/lib/data/access/questions";

export const metadata: Metadata = { title: "My questions" };
// Read on every request, so an answer that changed since is shown as changed now.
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

/** What has happened to the answer since, if anything: no FAQ's words or id, only the fact. */
function answerNote(question: MyQuestion) {
  if (question.answerGone) return <p>This answer is no longer available.</p>;
  if (question.answerChanged) {
    return (
      <p>
        This answer has changed: <Link href="/chat">ask again</Link>.
      </p>
    );
  }
  return null;
}

export default async function MyQuestionsPage() {
  const { capabilities } = await requireEmployeeAccess();
  const questions = await myQuestions(capabilities);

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
    </>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
